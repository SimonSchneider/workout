# Builds the server into an empty image: one static binary and nothing else.
# There is no operating system inside to keep patched. Rebuild to pick up a
# new Go release or newer root certificates.
#
#   docker build -t workout .
#
# The build stage runs on the machine's own architecture and cross-compiles,
# so building for another platform (--platform linux/amd64) stays fast.

FROM --platform=$BUILDPLATFORM golang:1.26 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
ARG TARGETOS TARGETARCH
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w" -o /out/workout ./cmd/workout \
 && mkdir /out/data

FROM scratch
# Root certificates, for talking to the sign-in provider over HTTPS.
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /out/workout /workout
# The database lives here. Mount a volume on it; it must be writable by
# user 65532.
COPY --from=build --chown=65532:65532 /out/data /data
USER 65532:65532
WORKDIR /data
ENV WORKOUT_DB=/data/workout.db
EXPOSE 8080
VOLUME /data
ENTRYPOINT ["/workout"]
