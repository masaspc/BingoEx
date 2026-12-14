import { connection } from "./connection.js";

const url = new URL("/ws", window.location.origin);
url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
const socket = connection(url);
socket.connect();
export default socket;
