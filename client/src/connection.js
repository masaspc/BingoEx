// Only live connections may send commands. Rejoin from the latest snapshot
// on reconnect, never replay a queued draw, reset or claim.
export function connection(url, reconnect = true) {
  let ws,
    retry,
    attempts = 0;
  const listeners = new Map();
  const notify = (event, value) =>
    listeners.get(event)?.forEach((fn) => fn(value));
  const socket = {
    get connected() {
      return ws?.readyState === WebSocket.OPEN;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    off(event, fn) {
      listeners.get(event)?.delete(fn);
    },
    connect() {
      if (ws && ws.readyState <= WebSocket.OPEN) return;
      clearTimeout(retry);
      const current = (ws = new WebSocket(url));
      current.onopen = () => {
        attempts = 0;
        notify("connect");
      };
      current.onmessage = ({ data }) => {
        if (current !== ws) return;
        const [event, value] = JSON.parse(data);
        notify(event, value);
      };
      current.onclose = () => {
        if (current !== ws) return;
        notify("disconnect");
        if (reconnect)
          retry = setTimeout(
            socket.connect,
            Math.min(10000, 500 * 2 ** attempts++) + Math.random() * 300,
          );
      };
    },
    disconnect() {
      clearTimeout(retry);
      ws?.close();
      ws = undefined;
    },
    emit(event, value) {
      if (socket.connected) ws.send(JSON.stringify([event, value]));
    },
    timeout(ms) {
      const sender = {
        emit(event, callback) {
          const ack = event + ":ack";
          const done = (err, value) => {
            clearTimeout(timer);
            socket.off(ack, success);
            socket.off("disconnect", failed);
            callback(err, value);
          };
          const success = (value) => done(null, value);
          const failed = () => done(new Error("No response"));
          const timer = setTimeout(failed, ms);
          socket.on(ack, success);
          socket.on("disconnect", failed);
          socket.emit(event);
        },
      };
      return { ...sender, volatile: sender };
    },
  };
  return socket;
}
