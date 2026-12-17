# app-image self-test fixture (IMG-01 AC2). It reads its build secret but
# prints only its length and a short hash, never the value; oci-archive-check
# then proves no layer keeps it.
FROM busybox:1.37@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
RUN --mount=type=secret,id=NODE_AUTH_TOKEN \
    if [ -f /run/secrets/NODE_AUTH_TOKEN ]; then \
      echo "secret length: $(wc -c < /run/secrets/NODE_AUTH_TOKEN)"; \
      echo "secret sha256 prefix: $(sha256sum /run/secrets/NODE_AUTH_TOKEN | cut -c1-8)"; \
    else echo "no secret"; fi
COPY hello.txt /app/hello.txt
USER 10001
CMD ["cat", "/app/hello.txt"]
