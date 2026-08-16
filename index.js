import express from "express";
import http from "http";
import { Server } from "socket.io";
import cors from "cors";
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import bcrypt from "bcrypt";
import multer from "multer";
import path from "path";
import fs from "fs/promises";
import { existsSync } from "fs";

const prisma = new PrismaClient();
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: "*" },
    connectionStateRecovery: {}
});

const SECRET = "v10_ultra_privacy_2026";
const UPLOADS_DIR = "uploads";

if (!existsSync(UPLOADS_DIR)) {
    await fs.mkdir(UPLOADS_DIR);
}

app.use(cors());
app.use(express.json());
app.use("/uploads", express.static(UPLOADS_DIR));

// FIX: не используем req.user в diskStorage — он там недоступен.
// Имя файла формируем безопасно без привязки к пользователю здесь.
const storage = multer.diskStorage({
    destination: UPLOADS_DIR,
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, `avatar-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: 2 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowed = [".png", ".jpg", ".jpeg", ".webp"];
        const ext = path.extname(file.originalname).toLowerCase();
        if (allowed.includes(ext)) cb(null, true);
        else cb(new Error("Invalid file type. Only JPG, PNG and WEBP allowed."));
    }
});

const auth = (req, res, next) => {
    try {
        const token = req.headers.authorization;
        req.user = jwt.verify(token, SECRET);
        next();
    } catch {
        res.status(401).json({ error: "Session expired" });
    }
};

// --- AUTH ---

app.post("/register", async (req, res) => {
    const { login, password, email, birthDay, birthMonth } = req.body;

    if (!login || login.length < 3) return res.status(400).json({ error: "Login too short" });
    if (!password || password.length < 4) return res.status(400).json({ error: "Password too weak" });

    const hash = await bcrypt.hash(password, 10);

    try {
        const user = await prisma.user.create({
            data: {
                login,
                password: hash,
                nickname: login,
                handle: `user_${Math.floor(Math.random() * 10000)}`,
                email: email || null,
                birthDay: birthDay || null,
                birthMonth: birthMonth || null
            }
        });
        res.json({ token: jwt.sign({ id: user.id }, SECRET) });
    } catch (e) {
        console.error(e);
        res.status(400).json({ error: "Login already taken" });
    }
});

app.post("/login", async (req, res) => {
    const { login, password } = req.body;
    const user = await prisma.user.findUnique({ where: { login } });
    if (!user || !(await bcrypt.compare(password, user.password))) {
        return res.status(401).json({ error: "Wrong credentials" });
    }
    res.json({ token: jwt.sign({ id: user.id }, SECRET) });
});

app.get("/me", auth, async (req, res) => {
    res.json(await prisma.user.findUnique({ where: { id: req.user.id } }));
});

app.get("/users", auth, async (req, res) => {
    const { query } = req.query;
    res.json(await prisma.user.findMany({
        where: {
            NOT: { id: req.user.id },
            OR: [
                { nickname: { contains: query } },
                { handle: { contains: query } }
            ]
        },
        take: 15
    }));
});

// --- PROFILE UPDATE ---

app.post("/update-profile", auth, upload.single("avatar"), async (req, res) => {
    try {
        const { nickname, handle, email, birthDay, birthMonth } = req.body;
        const updateData = {};

        if (nickname) updateData.nickname = nickname.trim().slice(0, 32);
        if (email) updateData.email = email.trim();
        if (birthDay) updateData.birthDay = birthDay;
        if (birthMonth) updateData.birthMonth = birthMonth;

        if (handle) {
            const cleanHandle = handle.replace("@", "").toLowerCase().trim();
            if (!/^[a-z0-9_]{3,20}$/.test(cleanHandle)) {
                return res.status(400).json({ error: "Invalid handle" });
            }
            const exists = await prisma.user.findFirst({
                where: { handle: cleanHandle, NOT: { id: req.user.id } }
            });
            if (exists) return res.status(400).json({ error: "Handle taken" });
            updateData.handle = cleanHandle;
        }

        if (req.file) {
            // Удаляем старый аватар
            const user = await prisma.user.findUnique({ where: { id: req.user.id } });
            if (user.avatarUrl) {
                const oldPath = path.join(process.cwd(), user.avatarUrl.replace(/^\//, ""));
                await fs.unlink(oldPath).catch(() => {});
            }
            updateData.avatarUrl = `/uploads/${req.file.filename}`;
        }

        const updated = await prisma.user.update({
            where: { id: req.user.id },
            data: updateData
        });
        res.json(updated);
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: "Update failed" });
    }
});

// --- CHATS ---

app.post("/chat", auth, async (req, res) => {
    try {
        const { to } = req.body;
        const myId = req.user.id;
        if (!to) return res.status(400).json({ error: "Target ID required" });

        let chat = await prisma.chat.findFirst({
            where: {
                OR: [
                    { userAId: myId, userBId: to },
                    { userAId: to, userBId: myId }
                ]
            }
        });

        if (!chat) {
            chat = await prisma.chat.create({
                data: { userAId: myId, userBId: to }
            });
        }
        res.json(chat);
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: "Chat creation failed" });
    }
});

app.get("/messages/:chatId", auth, async (req, res) => {
    const messages = await prisma.message.findMany({
        where: { chatId: req.params.chatId },
        orderBy: { createdAt: "asc" }
    });
    res.json(messages);
});

app.get("/chats", auth, async (req, res) => {
    const me = req.user.id;
    const chats = await prisma.chat.findMany({
        where: { OR: [{ userAId: me }, { userBId: me }] },
        include: {
            messages: { orderBy: { createdAt: "desc" }, take: 1 },
            userA: true,
            userB: true
        },
        orderBy: { updatedAt: "desc" }
    });
    res.json(chats.map(c => ({
        id: c.id,
        peer: c.userAId === me ? c.userB : c.userA,
        lastMsg: c.messages[0]?.text || "",
        updatedAt: c.updatedAt
    })));
});

// --- SOCKET ---

io.use((socket, next) => {
    try {
        socket.user = jwt.verify(socket.handshake.auth.token, SECRET);
        next();
    } catch {
        next(new Error("Auth error"));
    }
});

io.on("connection", async (socket) => {
    const uid = socket.user.id;
    socket.join(`user_${uid}`);
    await prisma.user.update({ where: { id: uid }, data: { isOnline: true } });
    io.emit("status", { uid, online: true });

    socket.on("join_chat", (chatId) => {
        socket.rooms.forEach(r => r.startsWith("chat_") && socket.leave(r));
        socket.join(`chat_${chatId}`);
    });

    socket.on("message", async ({ chatId, text, replyToId }) => {
        if (!text?.trim()) return;
        const msg = await prisma.message.create({
            data: { chatId, text: text.slice(0, 4000), senderId: uid, replyToId }
        });
        await prisma.chat.update({ where: { id: chatId }, data: { updatedAt: new Date() } });
        io.to(`chat_${chatId}`).emit("message", msg);

        const chat = await prisma.chat.findUnique({ where: { id: chatId } });
        io.to(`user_${chat.userAId}`).to(`user_${chat.userBId}`).emit("update_chats");
    });

    socket.on("typing", (d) => socket.to(`chat_${d.chatId}`).emit("typing", d));

    socket.on("disconnect", async () => {
        setTimeout(async () => {
            const active = await io.in(`user_${uid}`).fetchSockets();
            if (active.length === 0) {
                await prisma.user.update({ where: { id: uid }, data: { isOnline: false } });
                io.emit("status", { uid, online: false });
            }
        }, 3000);
    });
});

server.listen(3001, () => console.log("🚀 Backend running on port 3001"));
