import "dotenv/config";
import cors from "cors";
import express from "express";
import http from "node:http";
import { Server } from "socket.io";
import {
  addMembersToGroup,
  createDirectChat,
  createGroupChat,
  createInviteLink,
  createMessage,
  findSession,
  getInvite,
  initializeStore,
  listChatsForUser,
  listContactsForUser,
  signIn
} from "./store.js";

function getAllowedOrigins() {
  const configured = process.env.CORS_ORIGIN || process.env.CLIENT_URL || "http://localhost:5173";
  return configured
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

const allowedOrigins = getAllowedOrigins();

// Express handles the HTTP API, while Socket.IO handles live events for chat updates.
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: allowedOrigins
  }
});

app.use(
  cors({
    origin: allowedOrigins
  })
);
app.use(express.json());

// Protect endpoints that require a logged-in user.
// The client sends the session token in the Authorization header.
async function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
  const auth = await findSession(token);
  if (!auth) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  req.auth = auth;
  next();
}

// Keep API error responses consistent across route handlers.
function handleError(res, error) {
  return res.status(400).json({ error: error.message || "Something went wrong." });
}

// Lightweight endpoint for quickly checking whether the API is alive.
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

// Lets the sign-in screen show who invited the user before they join.
app.get("/api/invites/:code", (req, res) => {
  getInvite(req.params.code)
    .then((invite) => {
      if (!invite) {
        return res.status(404).json({ error: "Invite link not found." });
      }

      res.json(invite);
    })
    .catch((error) => {
      handleError(res, error);
    });
});

// Create or resume a user session using phone number + display name.
app.post("/api/auth/signin", async (req, res) => {
  try {
    const result = await signIn(req.body);
    res.json(result);
  } catch (error) {
    handleError(res, error);
  }
});

// Return everything the frontend needs immediately after authentication.
// This avoids making separate requests for profile, chats, and contacts.
app.get("/api/bootstrap", requireAuth, async (req, res) => {
  try {
    const { user } = req.auth;
    res.json({
      user,
      chats: await listChatsForUser(user.id),
      contacts: await listContactsForUser(user.id)
    });
  } catch (error) {
    handleError(res, error);
  }
});

// Generate a shareable invite link that points back to the frontend app.
app.post("/api/invites", requireAuth, async (req, res) => {
  try {
    const origin = req.body.origin || process.env.CLIENT_URL || "http://localhost:5173";
    const invite = await createInviteLink(req.auth.user.id, origin);
    res.json(invite);
  } catch (error) {
    handleError(res, error);
  }
});

// Create a direct one-to-one chat, or return the existing one if it already exists.
app.post("/api/chats/direct", requireAuth, async (req, res) => {
  try {
    const chat = await createDirectChat(req.auth.user.id, req.body.otherUserId);
    // Every member gets a live event so their sidebar updates immediately.
    chat.memberIds.forEach((memberId) => io.to(memberId).emit("chat:upsert", chat));
    res.json(chat);
  } catch (error) {
    handleError(res, error);
  }
});

// Create a named group chat with the selected members.
app.post("/api/chats/group", requireAuth, async (req, res) => {
  try {
    const chat = await createGroupChat(req.auth.user.id, req.body.name, req.body.memberIds);
    chat.memberIds.forEach((memberId) => io.to(memberId).emit("chat:upsert", chat));
    res.json(chat);
  } catch (error) {
    handleError(res, error);
  }
});

// Persist a new message, then broadcast it in real time to all chat members.
app.post("/api/chats/:chatId/messages", requireAuth, async (req, res) => {
  try {
    const message = await createMessage(req.auth.user.id, req.params.chatId, req.body.content);
    // We fetch the sender's chats so we can identify who belongs to this conversation.
    const chats = await listChatsForUser(req.auth.user.id);
    const currentChat = chats.find((chat) => chat.id === req.params.chatId);
    currentChat?.memberIds.forEach((memberId) => {
      io.to(memberId).emit("message:new", {
        chatId: req.params.chatId,
        message
      });
    });
    res.json(message);
  } catch (error) {
    handleError(res, error);
  }
});

// Allows members of a group chat to bring more users into that conversation.
app.post("/api/groups/:chatId/members", requireAuth, async (req, res) => {
  try {
    const chat = await addMembersToGroup(req.auth.user.id, req.params.chatId, req.body.memberIds);
    chat.memberIds.forEach((memberId) => io.to(memberId).emit("chat:upsert", chat));
    res.json(chat);
  } catch (error) {
    handleError(res, error);
  }
});

// Every socket connection must map to a valid app session before we trust it.
io.use((socket, next) => {
  findSession(socket.handshake.auth?.token)
    .then((auth) => {
      if (!auth) {
        return next(new Error("Unauthorized"));
      }

      socket.data.user = auth.user;
      next();
    })
    .catch((error) => {
      next(error);
    });
});

// Register live chat behaviors for each connected user.
io.on("connection", (socket) => {
  const user = socket.data.user;
  // Each user gets a personal room so server-side code can target them directly.
  socket.join(user.id);

  // The frontend joins per-chat rooms so typing indicators stay scoped to the active chat.
  socket.on("chat:join", (chatId) => {
    socket.join(chatId);
  });

  // Broadcast typing state to everyone else in the same chat room.
  socket.on("typing:start", ({ chatId }) => {
    socket.to(chatId).emit("typing:update", {
      chatId,
      userId: user.id,
      name: user.name,
      active: true
    });
  });

  // Clear the typing indicator once the user pauses or sends the message.
  socket.on("typing:stop", ({ chatId }) => {
    socket.to(chatId).emit("typing:update", {
      chatId,
      userId: user.id,
      name: user.name,
      active: false
    });
  });
});

// Start both the HTTP API and the WebSocket server on the same port.
const PORT = process.env.PORT || 4000;
initializeStore()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`CoolChat server listening on http://localhost:${PORT}`);
    });
  })
  .catch((error) => {
    console.error("Failed to start CoolChat server:", error);
    process.exit(1);
  });
