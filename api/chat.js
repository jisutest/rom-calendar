// 가족 채팅: 글과 사진 — 모두 가족 비밀번호 필요
//   GET  /api/chat              최근 메시지 (오래된 것부터)
//   GET  /api/chat?photo=ID     사진 (jpeg)
//   POST /api/chat              { who, text, photo: "data:image/jpeg;base64,..." , w, h }
//   POST /api/chat?read=1       { who, at }  여기까지 읽었어요 (읽음 표시용)
//   DELETE /api/chat?id=ID     메시지(와 사진) 지우기
// 사진은 화면에서 줄여서(긴 쪽 1600px, jpeg) 보내고, Redis에 메시지와 따로 저장한다.
import { randomUUID } from "node:crypto";
import { checkAuth, send, redisCmd } from "./_store.js";

const KEY = "rom:chat";
const READ = "rom:chatread"; // who -> last read message time
const PHOTO = id => `rom:photo:${id}`;
const WHO = ["dad", "mom", "romi"];
const SHOW = 400;          // 한 번에 보내는 최근 메시지 수
const KEEP = 5000;         // 이보다 많아지면 오래된 것부터 지움
const MAX_PHOTO = 900_000; // base64 글자 수 (약 650KB 사진)

async function readJson(req, limit) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") { try { return JSON.parse(req.body); } catch { return null; } }
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > limit) return null; }
  try { return JSON.parse(raw || "null"); } catch { return null; }
}

async function allMessages() {
  const flat = (await redisCmd(["HGETALL", KEY])) || [];
  const out = [];
  for (let i = 0; i < flat.length; i += 2) { try { out.push({ id: flat[i], ...JSON.parse(flat[i + 1]) }); } catch {} }
  return out.sort((a, b) => a.at - b.at);
}

export default async function handler(req, res) {
  try {
    if (!(await checkAuth(req, res))) return;
    const q = new URL(req.url, "http://x").searchParams;

    if (req.method === "GET" && q.get("photo")) {
      const id = q.get("photo");
      if (!/^[\w-]{1,64}$/.test(id)) return send(res, 400, { error: "invalid" });
      const b64 = await redisCmd(["GET", PHOTO(id)]);
      if (!b64) return send(res, 404, { error: "not_found", message: "지워진 사진이에요." });
      const buf = Buffer.from(String(b64), "base64");
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
      return res.end(buf);
    }

    if (req.method === "GET") {
      const all = await allMessages();
      const flat = (await redisCmd(["HGETALL", READ])) || [];
      const reads = {};
      for (let i = 0; i < flat.length; i += 2) if (WHO.includes(flat[i])) reads[flat[i]] = Number(flat[i + 1]) || 0;
      return send(res, 200, { messages: all.slice(-SHOW), total: all.length, reads });
    }

    if (req.method === "POST" && q.get("read")) {
      const b = await readJson(req, 2000);
      const who = b && WHO.includes(b.who) ? b.who : null;
      const at = Math.min(Date.now() + 60_000, Math.max(0, Math.round(Number(b && b.at)) || 0));
      if (!who || !at) return send(res, 400, { error: "invalid" });
      const prev = Number(await redisCmd(["HGET", READ, who])) || 0;
      if (at > prev) await redisCmd(["HSET", READ, who, String(at)]);
      return send(res, 200, { who, at: Math.max(at, prev) });
    }

    if (req.method === "POST") {
      const b = await readJson(req, MAX_PHOTO + 20_000);
      if (!b || typeof b !== "object") return send(res, 413, { error: "too_big", message: "사진이 너무 커요. 다른 사진으로 해 볼까요?" });
      const who = WHO.includes(b.who) ? b.who : null;
      const text = String(b.text || "").trim().slice(0, 2000);
      let photo = "";
      if (b.photo) {
        const m = String(b.photo).match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
        if (!m || m[1].length > MAX_PHOTO) return send(res, 413, { error: "too_big", message: "사진이 너무 커요. 다른 사진으로 해 볼까요?" });
        photo = m[1];
      }
      if (!who || (!text && !photo)) return send(res, 400, { error: "invalid", message: "보낼 내용이 없어요." });
      const id = randomUUID();
      const msg = { who, text, at: Date.now() };
      if (photo) {
        await redisCmd(["SET", PHOTO(id), photo]);
        msg.photo = id;
        msg.w = Math.min(10000, Math.max(1, Math.round(Number(b.w)) || 1));
        msg.h = Math.min(10000, Math.max(1, Math.round(Number(b.h)) || 1));
      }
      await redisCmd(["HSET", KEY, id, JSON.stringify(msg)]);
      // 너무 많아지면 오래된 것부터 정리
      if (Number(await redisCmd(["HLEN", KEY])) > KEEP) {
        const old = (await allMessages()).slice(0, 200);
        for (const o of old) { await redisCmd(["HDEL", KEY, o.id]); if (o.photo) await redisCmd(["DEL", PHOTO(o.photo)]); }
      }
      return send(res, 201, { id, ...msg });
    }

    if (req.method === "DELETE") {
      const id = q.get("id");
      if (!id || !/^[\w-]{1,64}$/.test(id)) return send(res, 400, { error: "invalid" });
      const raw = (await redisCmd(["HGETALL", KEY])) || [];
      let msg = null;
      for (let i = 0; i < raw.length; i += 2) if (raw[i] === id) { try { msg = JSON.parse(raw[i + 1]); } catch {} }
      await redisCmd(["HDEL", KEY, id]);
      if (msg && msg.photo) await redisCmd(["DEL", PHOTO(msg.photo)]);
      return send(res, 200, { id });
    }

    res.setHeader("Allow", "GET, POST, DELETE");
    return send(res, 405, { error: "method" });
  } catch (e) {
    console.error(e);
    if (e.code === "no_db") return send(res, 503, { error: "no_db", message: "저장소(DB)가 연결되지 않아 보낼 수 없어요." });
    return send(res, 500, { error: "server", message: "서버에서 문제가 생겼어요. 잠시 후 다시 시도해 주세요." });
  }
}
