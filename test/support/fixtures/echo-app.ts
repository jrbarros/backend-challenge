// Stand-in for the app in the cluster tests: it answers GET /health/live like the real one and exits 0 on SIGTERM.
// ECHO_MODE makes it misbehave: silent (alive, never listens), crash (exits 3 at once), stubborn (ignores SIGTERM),
// chatty (prints more than the log buffer holds before it listens), liar (answers /health/live with another instanceId),
// selfkill (dies by SIGKILL at once). GET /exit?code=N and GET /selfkill make a healthy instance die on its own.
const mode = process.env.ECHO_MODE;
const id = process.env.INSTANCE_ID;
console.log(`echo-app ${id} pid=${process.pid} mode=${mode ?? "normal"}`);
console.error(`echo-app ${id} stderr line`);

if (mode === "crash") process.exit(3);
if (mode === "selfkill") process.kill(process.pid, "SIGKILL");
process.on("SIGTERM", () => {
  console.log("echo-app got SIGTERM");
  if (mode !== "stubborn") process.exit(0);
});
if (mode === "chatty") {
  for (let i = 0; i < 400; i++)
    console.log(`line-${String(i).padStart(4, "0")} ${"x".repeat(500)}`);
  console.log("LAST-LINE");
}

if (mode === "silent") {
  setInterval(() => {}, 1 << 30); // alive, never listening
} else {
  Bun.serve({
    hostname: "127.0.0.1",
    port: Number(process.env.PORT),
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/health/live")
        return Response.json({
          status: "ok",
          instanceId: mode === "liar" ? "someone-else" : id,
          pid: process.pid,
        });
      if (path === "/env") return Response.json(process.env);
      if (path === "/exit")
        setTimeout(
          () => process.exit(Number(new URL(req.url).searchParams.get("code"))),
          10,
        );
      if (path === "/selfkill") process.kill(process.pid, "SIGKILL");
      return new Response("not found", { status: 404 });
    },
  });
}
