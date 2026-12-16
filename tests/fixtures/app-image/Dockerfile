# app-image self-test fixture (IMG-01 AC2). It reads its build secret but
# prints only its length and a short hash, never the value; oci-archive-check
# then proves no layer keeps it.
FROM busybox:1.37@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
RUN --mount=type=secret,id=node_auth_token \
    if [ -f /run/secrets/node_auth_token ]; then \
      echo "secret length: $(wc -c < /run/secrets/node_auth_token)"; \
      echo "secret sha256 prefix: $(sha256sum /run/secrets/node_auth_token | cut -c1-8)"; \
    else echo "no secret"; fi
COPY hello.txt /app/hello.txt
USER 10001
CMD ["cat", "/app/hello.txt"]
