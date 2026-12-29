package main

// What differs on Cloudflare: the database belongs to the Durable Object that
// runs this program, and requests to other websites go through JavaScript.
// cloudflare/worker.js offers two functions for the database: exec runs SQL,
// and begin starts a transaction. This comes from Butterbean.

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"net/http"
	"syscall/js"
)

// host is read once, at the start, which keeps programs apart that share a
// JavaScript environment.
var host = js.Global().Get("workout")

var outbound http.RoundTripper = fetch{}

type fetch struct{}

func (fetch) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	// Leaves redirects to http.Client, which has rules for them.
	r.Header.Set("js.fetch:redirect", "manual")
	return http.DefaultTransport.RoundTrip(r)
}

// Durable Objects take care of these themselves.
var settings []string

// connect opens the object's only database, whatever the path.
func connect(string) (*sql.DB, error) { return sql.OpenDB(durable{}), nil }

// durable is a database/sql driver.
type durable struct{}

func (durable) Connect(context.Context) (driver.Conn, error) { return &durableConn{}, nil }
func (d durable) Driver() driver.Driver                      { return d }
func (durable) Open(string) (driver.Conn, error)             { return &durableConn{}, nil }

type durableConn struct{}

func (*durableConn) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("prepared statements aren't supported")
}
func (*durableConn) Close() error { return nil }
func (c *durableConn) Begin() (driver.Tx, error) {
	return c.BeginTx(context.Background(), driver.TxOptions{})
}

// BeginTx starts a transaction, which JavaScript keeps open until it's told how
// it ends.
func (*durableConn) BeginTx(context.Context, driver.TxOptions) (driver.Tx, error) {
	started := make(chan js.Value, 1)
	tx := &durableTx{done: make(chan error, 1)}
	onStart := js.FuncOf(func(_ js.Value, args []js.Value) any { started <- args[0]; return nil })
	onEnd := js.FuncOf(func(js.Value, []js.Value) any { tx.done <- nil; return nil })
	onError := js.FuncOf(func(_ js.Value, args []js.Value) any { tx.done <- js.Error{Value: args[0]}; return nil })
	tx.release = func() { onStart.Release(); onEnd.Release(); onError.Release() }
	host.Call("begin", onStart).Call("then", onEnd, onError)
	select {
	case tx.end = <-started:
		return tx, nil
	case err := <-tx.done:
		tx.release()
		return nil, fmt.Errorf("begin: %w", err)
	}
}

type durableTx struct {
	end     js.Value
	done    chan error
	release func()
}

func (tx *durableTx) Commit() error   { return tx.finish(true) }
func (tx *durableTx) Rollback() error { return tx.finish(false) }

func (tx *durableTx) finish(commit bool) error {
	defer tx.release()
	tx.end.Invoke(commit)
	return <-tx.done
}

func (*durableConn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	res, err := exec(query, args)
	if err != nil {
		return nil, err
	}
	rows := &durableRows{values: res.Get("rows"), columns: make([]string, res.Get("columns").Length())}
	for i := range rows.columns {
		rows.columns[i] = res.Get("columns").Index(i).String()
	}
	return rows, nil
}

func (*durableConn) ExecContext(_ context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	if _, err := exec(query, args); err != nil {
		return nil, err
	}
	res, err := exec(`SELECT changes()`, nil)
	if err != nil {
		return nil, err
	}
	return driver.RowsAffected(res.Get("rows").Index(0).Index(0).Int()), nil
}

func exec(query string, args []driver.NamedValue) (res js.Value, err error) {
	in := []any{query}
	for _, arg := range args {
		switch v := arg.Value.(type) {
		case bool:
			if v {
				in = append(in, 1)
			} else {
				in = append(in, 0)
			}
		case int64:
			if v > 1<<53 || v < -1<<53 {
				return res, fmt.Errorf("%d is too large for JavaScript", v)
			}
			in = append(in, float64(v))
		case []byte:
			bytes := js.Global().Get("Uint8Array").New(len(v))
			js.CopyBytesToJS(bytes, v)
			in = append(in, bytes)
		case nil, float64, string:
			in = append(in, v)
		default:
			return res, fmt.Errorf("can't store a %T", v)
		}
	}
	defer func() { // is how exceptions arrive
		switch r := recover().(type) {
		case nil:
		case js.Error:
			err = r
		default:
			panic(r)
		}
	}()
	return host.Call("exec", in...), nil
}

type durableRows struct {
	columns []string
	values  js.Value
	next    int
}

func (r *durableRows) Columns() []string { return r.columns }
func (r *durableRows) Close() error      { return nil }

func (r *durableRows) Next(dest []driver.Value) error {
	if r.next == r.values.Length() {
		return io.EOF
	}
	row := r.values.Index(r.next)
	r.next++
	for i := range dest {
		switch v := row.Index(i); v.Type() {
		case js.TypeNull:
			dest[i] = nil
		case js.TypeString:
			dest[i] = v.String()
		case js.TypeNumber: // which doesn't say if it was an integer
			if f := v.Float(); f == float64(int64(f)) {
				dest[i] = int64(f)
			} else {
				dest[i] = f
			}
		case js.TypeObject:
			bytes := js.Global().Get("Uint8Array").New(v)
			b := make([]byte, bytes.Length())
			js.CopyBytesToGo(b, bytes)
			dest[i] = b
		default:
			return fmt.Errorf("unexpected %s from the database", v.Type())
		}
	}
	return nil
}
