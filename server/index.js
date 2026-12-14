import { DurableObject } from "cloudflare:workers";
import { createGame } from "./game.js";

export default {
  fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    if (pathname !== "/api/health") {
      if (pathname !== "/ws") return new Response(null, { status: 404 });
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
        return new Response(null, { status: 426 });
      const source = request.headers.get("Origin");
      if (source && source !== origin)
        return new Response(null, { status: 403 });
    }
    return env.GAME.getByName("venue").fetch(request);
  },
};

function send(ws, event, payload) {
  if (ws.readyState === WebSocket.OPEN)
    ws.send(JSON.stringify([event, payload]));
}

export class BingoGame extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const storage = ctx.storage;
    const sql = storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS game (id INTEGER PRIMARY KEY, data TEXT NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS players (id TEXT PRIMARY KEY, data TEXT NOT NULL)",
    );
    const row = sql.exec("SELECT data FROM game WHERE id=1").toArray()[0];
    const active = new Set(
      ctx.getWebSockets().map((ws) => ws.deserializeAttachment().id),
    );
    const restored = row && { ...JSON.parse(row.data), players: new Map() };
    if (restored) {
      for (const { id, data } of sql.exec("SELECT id,data FROM players")) {
        const player = JSON.parse(data);
        player.connected = active.has(player.socketId);
        restored.players.set(id, player);
      }
    }

    // Write the changed card only. Connection membership lives with the socket.
    const save = ({ players, ...game }, player, reset) => {
      storage.transactionSync(() => {
        if (reset) sql.exec("DELETE FROM players");
        if (player)
          sql.exec(
            "INSERT OR REPLACE INTO players VALUES (?,?)",
            player.id,
            JSON.stringify(player),
          );
        if (!player || player.hasClaimed || !this.saved)
          sql.exec(
            "INSERT OR REPLACE INTO game VALUES (1,?)",
            JSON.stringify(game),
          );
      });
      this.saved = true;
    };
    this.saved = Boolean(row);
    const channel = (room) => ({
      emit: (event, payload) => {
        const message = JSON.stringify([event, payload]);
        for (const ws of ctx.getWebSockets(
          room === "host" || room === "display" ? undefined : room,
        )) {
          if (room && !ws.deserializeAttachment().rooms.includes(room))
            continue;
          if (ws.readyState === WebSocket.OPEN) ws.send(message);
        }
      },
    });
    this.game = createGame({ ...channel(), to: channel }, env.HOST_PASSWORD, {
      restored,
      save,
      wake: (at) => storage.setAlarm(at),
    });
  }

  fetch(request) {
    if (new URL(request.url).pathname === "/api/health")
      return Response.json({
        ok: true,
        name: "BingoEx server",
        phase: this.game.phase,
      });
    const [client, ws] = Object.values(new WebSocketPair());
    const id = crypto.randomUUID();
    this.ctx.acceptWebSocket(ws, [id]);
    ws.serializeAttachment({ id, rooms: [id], data: {} });
    return new Response(null, { status: 101, webSocket: client });
  }

  // Only server-assigned roles and session identifiers survive hibernation.
  dispatch(ws, event, payload) {
    const session = ws.deserializeAttachment();
    const rooms = new Set(session.rooms);
    const socket = {
      id: session.id,
      data: session.data,
      rooms,
      emit: (name, value) => send(ws, name, value),
      join: (room) => {
        rooms.add(room);
        ws.serializeAttachment({ ...session, rooms: [...rooms] });
      },
    };
    this.game.dispatch(socket, event, payload);
    if (event === "player:join") ws.serializeAttachment(session);
  }

  webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 16384)
      return ws.close(1008, "invalid message");
    let packet;
    try {
      packet = JSON.parse(raw);
    } catch {
      return ws.close(1008, "invalid JSON");
    }
    if (!Array.isArray(packet)) return;
    const [event, payload] = packet;
    if (typeof event !== "string" || event === "disconnect") return;
    if (event.startsWith("host:") && !this.env.HOST_PASSWORD)
      return send(ws, "host:authFailed", "主催者パスワードが未設定です。");
    this.dispatch(ws, event, payload);
  }
  webSocketClose(ws) {
    this.dispatch(ws, "disconnect");
  }
  webSocketError(ws) {
    this.dispatch(ws, "disconnect");
  }
  alarm() {
    this.game.resume();
  }
}
