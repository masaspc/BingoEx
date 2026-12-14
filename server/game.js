const CLAIM_COOLDOWN_MS = 500;
const DRAW_LEAD_MS = 200;
const DRAW_REVEAL_MS = 3510;
const DRAW_TOTAL_MS = 4160;

// ==============================
// ゲーム状態
// ==============================
const initialState = () => ({
  // プレイヤー一覧 (uuid -> player)
  players: new Map(),
  // 抽選済みの番号
  drawnNumbers: [],
  // 最新の抽選番号
  lastDrawn: null,
  draw: null,
  // 景品数（上限）
  prizeCount: 5,
  // 景品名の配列 (index 0 が最初の当選者に割り当て)
  prizeNames: [],
  // 当選者一覧 { playerId, name, prizeIndex, prizeName, timestamp }
  winners: [],
  // ゲームフェーズ: "setup" | "prizeInput" | "playing" | "finished"
  phase: "setup",
});

export function createGame(io, HOST_PASSWORD, { restored, save, wake } = {}) {
  let state = restored ?? initialState();
  let revealTimer;
  let finishTimer;

  function cancelDraw() {
    clearTimeout(revealTimer);
    clearTimeout(finishTimer);
    state.draw = null;
    delete state.pendingNumber;
  }

  function scheduleDraw(draw) {
    wake(draw.endsAt + 1000);
    // The result remains private until reveal; history, cards and claims use
    // only committed numbers. Disconnecting a host does not cancel a draw.
    if (!draw.revealed)
      revealTimer = setTimeout(() => {
        if (state.draw !== draw || state.phase !== "playing") return;
        const next = state.pendingNumber;
        delete state.pendingNumber;
        state.drawnNumbers.push(next);
        state.lastDrawn = next;
        draw.revealed = true;
        broadcastState();
      }, draw.revealAt - Date.now());
    finishTimer = setTimeout(() => {
      if (state.draw !== draw) return;
      state.draw = null;
      delete state.pendingNumber;
      broadcastState();
    }, draw.endsAt - Date.now());
  }

  function drawSnapshot() {
    return { draw: state.draw, serverNow: Date.now() };
  }

  // ==============================
  // ヘルパー関数
  // ==============================

  /**
   * 標準的な5x5ビンゴカードを生成する
   * 列ごとの範囲:
   *   B: 1-15, I: 16-30, N: 31-45, G: 46-60, O: 61-75
   * 中央 (N列3行目) は FREE
   */
  function generateBingoCard() {
    const ranges = [
      [1, 15],
      [16, 30],
      [31, 45],
      [46, 60],
      [61, 75],
    ];
    const card = [];
    for (let col = 0; col < 5; col++) {
      const [min, max] = ranges[col];
      const pool = [];
      for (let n = min; n <= max; n++) pool.push(n);
      // シャッフルして先頭5つを取得
      for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      card.push(pool.slice(0, 5));
    }

    // card[col][row] -> grid[row][col] に転置
    const grid = [];
    for (let row = 0; row < 5; row++) {
      const r = [];
      for (let col = 0; col < 5; col++) {
        if (col === 2 && row === 2) {
          r.push({ number: 0, free: true });
        } else {
          r.push({ number: card[col][row], free: false });
        }
      }
      grid.push(r);
    }
    return grid;
  }

  /**
   * プレイヤーのカードとドロー済み番号からビンゴ(揃っている列)の数を計算
   */
  function countBingoLines(card, drawn) {
    const drawnSet = new Set(drawn);
    const isMarked = (cell) => cell.free || drawnSet.has(cell.number);

    let lines = 0;
    // 横
    for (let r = 0; r < 5; r++) {
      if (card[r].every(isMarked)) lines++;
    }
    // 縦
    for (let c = 0; c < 5; c++) {
      let ok = true;
      for (let r = 0; r < 5; r++) {
        if (!isMarked(card[r][c])) {
          ok = false;
          break;
        }
      }
      if (ok) lines++;
    }
    // 対角
    let diag1 = true;
    let diag2 = true;
    for (let i = 0; i < 5; i++) {
      if (!isMarked(card[i][i])) diag1 = false;
      if (!isMarked(card[i][4 - i])) diag2 = false;
    }
    if (diag1) lines++;
    if (diag2) lines++;
    return lines;
  }

  /**
   * ホスト画面に送るプレイヤー情報リスト (カードを除外)
   */
  function serializePlayersForHost() {
    return Array.from(state.players.values()).map((p) => ({
      id: p.id,
      name: p.name,
      bingoLines: countBingoLines(p.card, state.drawnNumbers),
      hasClaimed: p.hasClaimed,
      isWinner: state.winners.some((w) => w.playerId === p.id),
      connected: p.connected,
    }));
  }

  /**
   * 会場の投影・受付画面用。カード、認証情報、未発表の景品名は公開しない。
   */
  function serializeDisplayState() {
    return {
      ...drawSnapshot(),
      drawnNumbers: state.drawnNumbers,
      lastDrawn: state.lastDrawn,
      prizeCount: state.prizeCount,
      phase: state.phase,
      winnersCount: state.winners.length,
      playerCount: state.players.size,
      connectedCount: Array.from(state.players.values()).filter(
        (p) => p.connected,
      ).length,
      winners: state.winners.map(({ name, prizeIndex, prizeName }) => ({
        name,
        prizeIndex,
        prizeName,
      })),
    };
  }

  /**
   * 全体用ステート (未発表の景品名はホストにのみ送信)
   */
  function broadcastState(changedPlayer, reset = false, joiningSocket) {
    save?.(state, changedPlayer, reset);
    const publicState = {
      ...drawSnapshot(),
      drawnNumbers: state.drawnNumbers,
      lastDrawn: state.lastDrawn,
      prizeCount: state.prizeCount,
      phase: state.phase,
      winnersCount: state.winners.length,
    };

    // プレイヤーに配信 (景品名や他プレイヤー情報は送らない)
    if (joiningSocket) joiningSocket.emit("state:update", publicState);
    else if (!changedPlayer || changedPlayer.hasClaimed)
      io.emit("state:update", publicState);

    // ホストにだけ詳細情報を送信
    io.to("host").emit("host:update", {
      ...publicState,
      prizeNames: state.prizeNames,
      winners: state.winners,
      players: serializePlayersForHost(),
    });

    io.to("display").emit("display:update", serializeDisplayState());
  }

  /**
   * このソケットがホストとして認証済みかを確認する
   */
  function isHost(socket) {
    return (
      socket.data && socket.data.isHost === true && socket.rooms.has("host")
    );
  }

  // ==============================
  // WebSocket 通信
  // ==============================
  function dispatch(socket, event, input) {
    switch (event) {
      case "clock:sync": {
        socket.emit(event + ":ack", Date.now());
        return;
      }

      // ------ 会場の読み取り専用画面 ------
      case "display:join": {
        socket.join("display");
        socket.emit("display:update", serializeDisplayState());
        return;
      }

      // ------ ホスト ------
      case "host:join": {
        const { password } = input ?? {};

        if (!HOST_PASSWORD || password !== HOST_PASSWORD) {
          socket.emit(
            "host:authFailed",
            "ホスト用パスワードが正しくありません。",
          );
          return;
        }
        socket.data.isHost = true;
        socket.join("host");

        socket.emit("host:authOk");
        socket.emit("host:update", {
          ...drawSnapshot(),
          drawnNumbers: state.drawnNumbers,
          lastDrawn: state.lastDrawn,
          prizeCount: state.prizeCount,
          prizeNames: state.prizeNames,
          phase: state.phase,
          winners: state.winners,
          winnersCount: state.winners.length,
          players: serializePlayersForHost(),
        });
        return;
      }

      // 景品数を設定 (その後 prizeInput フェーズに移行)
      case "host:setPrizeCount": {
        const { count } = input ?? {};
        if (typeof count !== "number" && typeof count !== "string") return;

        if (!isHost(socket)) {
          socket.emit(
            "error:message",
            "ホスト認証が切れました。ページを再読み込みしてください。",
          );
          return;
        }
        const n = Number(count);
        if (!Number.isInteger(n) || n < 1 || n > 50) {
          socket.emit(
            "error:message",
            "景品数は 1〜50 の範囲で指定してください。",
          );
          return;
        }
        cancelDraw();
        state.prizeCount = n;
        // 既存の景品名を長さに揃える
        const names = Array.isArray(state.prizeNames)
          ? state.prizeNames.slice(0, n)
          : [];
        while (names.length < n) names.push("");
        state.prizeNames = names;
        state.phase = "prizeInput";
        broadcastState();
        return;
      }

      // 景品名を一括で設定 (設定後 playing フェーズに移行)
      case "host:setPrizeNames": {
        const { names } = input ?? {};

        if (!isHost(socket)) {
          socket.emit(
            "error:message",
            "ホスト認証が切れました。ページを再読み込みしてください。",
          );
          return;
        }
        if (!Array.isArray(names)) {
          socket.emit(
            "error:message",
            "景品名のデータ形式が正しくありません。",
          );
          return;
        }
        // prizeCount に満たない/超える場合は自動で調整して受理する (UI 同期の race 防止)
        let adjusted = names.slice(0, state.prizeCount);
        while (adjusted.length < state.prizeCount) adjusted.push("");
        cancelDraw();
        state.prizeNames = adjusted.map((v, i) =>
          typeof v === "string" && v.trim() ? v.trim() : `景品 ${i + 1}`,
        );
        state.phase = "playing";
        broadcastState();
        return;
      }

      // 番号を引く
      case "host:draw": {
        if (!isHost(socket)) return;
        // One shared lock covers all hosts, including the result emphasis.
        if (state.draw) return;
        if (state.phase !== "playing") {
          socket.emit("error:message", "まだゲームが開始されていません。");
          return;
        }
        if (state.winners.length >= state.prizeCount) {
          socket.emit(
            "error:message",
            "景品数の上限に達したため、これ以上抽選できません。",
          );
          return;
        }
        if (state.drawnNumbers.length >= 75) {
          socket.emit("error:message", "1〜75 の番号をすべて引き切りました。");
          return;
        }
        const remaining = [];
        const drawnSet = new Set(state.drawnNumbers);
        for (let i = 1; i <= 75; i++) if (!drawnSet.has(i)) remaining.push(i);
        const next = remaining[Math.floor(Math.random() * remaining.length)];
        const startedAt = Date.now() + DRAW_LEAD_MS;
        const draw = {
          id: crypto.randomUUID(),
          startedAt,
          revealAt: startedAt + DRAW_REVEAL_MS,
          endsAt: startedAt + DRAW_TOTAL_MS,
          revealed: false,
        };
        state.pendingNumber = next;
        state.draw = draw;
        socket.emit(event + ":ack", { accepted: true });
        broadcastState();
        scheduleDraw(draw);
        return;
      }

      // ゲームリセット — 全プレイヤーを退出させ名前入力からやり直し
      case "host:reset": {
        if (!isHost(socket)) return;
        // 全プレイヤーに強制退出を通知
        for (const [, player] of state.players) {
          io.to(player.socketId).emit("player:forceReset");
        }
        cancelDraw();
        state = initialState();
        broadcastState(undefined, true);
        return;
      }

      // 景品数を変更するために setup に戻す
      case "host:backToSetup": {
        if (!isHost(socket)) return;
        cancelDraw();
        state.phase = "setup";
        broadcastState();
        return;
      }

      // ------ プレイヤー ------
      case "player:join": {
        const payload = input;
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          socket.emit(
            "error:message",
            "参加情報のデータ形式が正しくありません。",
          );
          return;
        }
        const { playerId, token, name } = payload;
        if (
          (playerId != null && typeof playerId !== "string") ||
          (token != null && typeof token !== "string") ||
          (!playerId && token)
        ) {
          socket.emit(
            "error:message",
            "参加情報のデータ形式が正しくありません。",
          );
          return;
        }
        const playerName =
          typeof name === "string" && name.trim()
            ? name.trim().slice(0, 20)
            : "名無し";

        const sendJoined = (player) => {
          const winner = state.winners.find((w) => w.playerId === player.id);
          socket.emit("player:joined", {
            playerId: player.id,
            token: player.token,
            name: player.name,
            card: player.card,
            won: winner
              ? { prizeIndex: winner.prizeIndex, prizeName: winner.prizeName }
              : null,
          });
          broadcastState(player, false, socket);
        };

        // 再起動・リセット後は、以前のカードを新しいカードに置き換えない。
        if (playerId && !state.players.has(playerId)) {
          socket.emit("player:sessionExpired", {
            message:
              "参加情報を復元できません。ゲームのリセットが行われた可能性があります。受付に確認してください。",
          });
          return;
        }

        // 既存プレイヤーとして再接続を試みる。認証は同じソケットでも省略しない。
        if (playerId) {
          const existing = state.players.get(playerId);
          if (!token || token !== existing.token) {
            socket.emit(
              "error:message",
              "このプレイヤーIDは既に使用されています。",
            );
            return;
          }
          if (socket.data.playerId && socket.data.playerId !== playerId) {
            socket.emit(
              "error:message",
              "すでに別のプレイヤーとして参加しています。",
            );
            return;
          }
          existing.socketId = socket.id;
          existing.connected = true;
          // ゲーム中 (playing/finished) は名前変更不可
          if (state.phase === "setup" || state.phase === "prizeInput") {
            existing.name = playerName;
          }
          socket.data.playerId = existing.id;
          sendJoined(existing);
          return;
        }

        // 初回参加の要求が重複しても、この接続に発行したカードを返す。
        const joinedPlayer = state.players.get(socket.data.playerId);
        if (joinedPlayer) {
          if (joinedPlayer.socketId !== socket.id) {
            socket.emit(
              "error:message",
              "別の接続で参加中です。ページを再読み込みしてください。",
            );
            return;
          }
          sendJoined(joinedPlayer);
          return;
        }

        const id = crypto.randomUUID();
        const newToken = Array.from(
          crypto.getRandomValues(new Uint8Array(24)),
          (n) => n.toString(16).padStart(2, "0"),
        ).join("");
        const player = {
          id,
          token: newToken,
          name: playerName,
          socketId: socket.id,
          card: generateBingoCard(),
          hasClaimed: false,
          connected: true,
          lastClaimAt: 0,
        };
        state.players.set(id, player);
        socket.data.playerId = id;
        sendJoined(player);
        return;
      }

      // プレイヤーがビンゴを申告
      case "player:claimBingo": {
        const id = socket.data.playerId;
        if (!id) return;
        const player = state.players.get(id);
        if (!player) return;
        // socket は本人のものか?
        if (player.socketId !== socket.id) return;
        // 連打防止
        const now = Date.now();
        if (player.lastClaimAt && now - player.lastClaimAt < CLAIM_COOLDOWN_MS)
          return;
        player.lastClaimAt = now;
        // playing フェーズ以外では拒否
        if (state.phase !== "playing") {
          socket.emit("error:message", "まだゲームが開始されていません。");
          return;
        }

        const lines = countBingoLines(player.card, state.drawnNumbers);
        if (lines < 1) {
          socket.emit("error:message", "まだビンゴになっていません。");
          return;
        }
        if (state.winners.some((w) => w.playerId === id)) {
          socket.emit("error:message", "すでに当選済みです。");
          return;
        }
        if (state.winners.length >= state.prizeCount) {
          socket.emit(
            "error:message",
            "景品数の上限に達しているため申告できません。",
          );
          return;
        }

        const prizeIndex = state.prizeCount - 1 - state.winners.length;
        const prizeName =
          state.prizeNames[prizeIndex] || `景品 ${prizeIndex + 1}`;
        const winner = {
          playerId: id,
          name: player.name,
          prizeIndex,
          prizeName,
          timestamp: Date.now(),
        };
        state.winners.push(winner);
        player.hasClaimed = true;

        // ホスト画面向けに当選イベントを配信 (景品名の表示演出用)
        io.to("host").emit("host:newWinner", winner);

        // 本人には当選した景品を通知
        io.to(socket.id).emit("player:won", {
          prizeIndex,
          prizeName,
        });

        if (state.winners.length >= state.prizeCount) {
          cancelDraw();
          state.phase = "finished";
        }

        broadcastState(player);
        return;
      }

      // ホストが当選者リストを要求
      case "host:exportResults": {
        if (!isHost(socket)) return;
        const results = state.winners.map((w) => ({
          rank: w.prizeIndex + 1,
          prizeName: w.prizeName,
          winnerName: w.name,
          timestamp: new Date(w.timestamp).toISOString(),
        }));
        socket.emit("host:resultsData", {
          exportedAt: new Date().toISOString(),
          totalPlayers: state.players.size,
          drawnCount: state.drawnNumbers.length,
          results,
        });
        return;
      }

      case "disconnect": {
        const id = socket.data.playerId;
        if (id) {
          const player = state.players.get(id);
          if (player && player.socketId === socket.id) {
            player.connected = false;
            broadcastState(player);
          }
        }
        return;
      }
    }
  }
  function resume() {
    const draw = state.draw;
    if (!draw) return;
    clearTimeout(revealTimer);
    clearTimeout(finishTimer);
    if (Date.now() >= draw.revealAt && !draw.revealed) {
      state.drawnNumbers.push(state.pendingNumber);
      state.lastDrawn = state.pendingNumber;
      delete state.pendingNumber;
      draw.revealed = true;
    }
    if (Date.now() >= draw.endsAt) cancelDraw();
    else scheduleDraw(draw);
    broadcastState();
  }
  if (state.draw) resume();
  return {
    dispatch,
    resume,
    get phase() {
      return state.phase;
    },
  };
}
