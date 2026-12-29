package main

// The server as WebAssembly, for Cloudflare Workers. cloudflare/worker.js runs
// it in a Durable Object and hands it one request at a time to answer.

import (
	"bytes"
	"context"
	"log"
	"net/http"
	"os"
	"runtime/debug"
	"syscall/js"

	workout "github.com/SimonSchneider/workout"
)

func main() {
	// The object may use 128 MB, and what WebAssembly has once taken stays taken.
	debug.SetMemoryLimit(64 << 20)
	handler, err := start()
	if err != nil {
		log.Printf("couldn't start: %v", err)
		host.Call("failed", err.Error())
		return
	}
	host.Call("ready", js.FuncOf(func(_ js.Value, args []js.Value) any {
		go serve(handler, args[0], args[1])
		return nil
	}))
	select {}
}

func start() (http.Handler, error) {
	cfg, err := loadConfig()
	if err != nil {
		return nil, err
	}
	db, instance, err := openDB("")
	if err != nil {
		return nil, err
	}
	a := newApp(cfg, db, instance)
	if who := os.Getenv("WORKOUT_RECOVER"); who != "" {
		// There is no command line, but only the owner can read the logs.
		if text, err := a.recover(context.Background(), who); err != nil {
			log.Printf("WORKOUT_RECOVER: %v", err)
		} else {
			log.Print(text)
		}
	}
	return a.handler(workout.Web), nil
}

// serve answers one request: { method, url, headers, body }.
func serve(handler http.Handler, req, answer js.Value) {
	w := &response{header: http.Header{}}
	func() {
		defer func() { // like net/http, so that one request can't take down the rest
			if err := recover(); err != nil {
				log.Printf("panic: %v\n%s", err, debug.Stack())
				*w = response{header: http.Header{}, status: http.StatusInternalServerError}
			}
		}()
		body := make([]byte, req.Get("body").Length())
		js.CopyBytesToGo(body, req.Get("body"))
		r, err := http.NewRequest(req.Get("method").String(), req.Get("url").String(), bytes.NewReader(body))
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		r.RequestURI = r.URL.RequestURI()
		headers := req.Get("headers")
		for i := range headers.Length() {
			r.Header.Add(headers.Index(i).Index(0).String(), headers.Index(i).Index(1).String())
		}
		handler.ServeHTTP(w, r)
	}()
	w.WriteHeader(http.StatusOK)
	headers := []any{}
	for name, values := range w.header {
		for _, v := range values {
			headers = append(headers, []any{name, v})
		}
	}
	body := js.Global().Get("Uint8Array").New(w.body.Len())
	js.CopyBytesToJS(body, w.body.Bytes())
	answer.Invoke(w.status, headers, body)
}

// response collects what a handler writes.
type response struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (w *response) Header() http.Header { return w.header }

func (w *response) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
}

func (w *response) Write(b []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	return w.body.Write(b)
}
