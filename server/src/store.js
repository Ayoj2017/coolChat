import { MongoClient } from "mongodb";
import { v4 as uuidv4 } from "uuid";

// Reuse the same MongoDB connection across requests.
let clientPromise;
let indexesPromise;

function getMongoUri() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error("MONGODB_URI is required.");
  }

  return uri;
}

function getDatabaseName() {
  return process.env.MONGODB_DB_NAME || "coolchat";
}

async function getDatabase() {
  if (!clientPromise) {
    const client = new MongoClient(getMongoUri());
    clientPromise = client.connect();
  }

  const client = await clientPromise;
  const database = client.db(getDatabaseName());

  if (!indexesPromise) {
    indexesPromise = Promise.all([
      database.collection("users").createIndex({ phoneNumber: 1 }, { unique: true }),
      database.collection("sessions").createIndex({ token: 1 }, { unique: true }),
      database.collection("sessions").createIndex({ userId: 1 }),
      database.collection("chats").createIndex(
        { directKey: 1 },
        { unique: true, partialFilterExpression: { directKey: { $exists: true } } }
      ),
      database.collection("inviteLinks").createIndex({ code: 1 }, { unique: true }),
      database.collection("messages").createIndex({ chatId: 1, createdAt: 1 })
    ]);
  }

  await indexesPromise;
  return database;
}

function normalizePhone(phoneNumber) {
  return String(phoneNumber || "")
    .replace(/[^\d+]/g, "")
    .trim();
}

function createSessionToken() {
  return uuidv4();
}

function sanitizeUser(user) {
  if (!user) {
    return null;
  }

  return {
    id: user.id,
    name: user.name,
    phoneNumber: user.phoneNumber,
    invitedBy: user.invitedBy || null,
    createdAt: user.createdAt
  };
}

function createDirectChatKey(memberIds) {
  return [...memberIds].sort().join(":");
}

function createInviteCode() {
  return Math.random().toString(36).slice(2, 10);
}

function toChatMap(chats) {
  return new Map(chats.map((chat) => [chat.id, { ...chat, messages: [] }]));
}

async function decorateChats(chats, currentUserId, db) {
  if (!chats.length) {
    return [];
  }

  const memberIds = [...new Set(chats.flatMap((chat) => chat.memberIds))];
  const chatIds = chats.map((chat) => chat.id);

  const [users, messages] = await Promise.all([
    db.collection("users").find({ id: { $in: memberIds } }).toArray(),
    db.collection("messages").find({ chatId: { $in: chatIds } }).sort({ createdAt: 1 }).toArray()
  ]);

  const userMap = new Map(users.map((user) => [user.id, user]));
  const chatMap = toChatMap(chats);

  messages.forEach((message) => {
    const targetChat = chatMap.get(message.chatId);
    if (!targetChat) {
      return;
    }

    targetChat.messages.push({
      ...message,
      sender: sanitizeUser(userMap.get(message.senderId))
    });
  });

  return chats.map((chat) => {
    const members = chat.memberIds
      .map((memberId) => sanitizeUser(userMap.get(memberId)))
      .filter(Boolean);

    const otherMembers = members.filter((member) => member.id !== currentUserId);
    const defaultName =
      chat.type === "direct"
        ? otherMembers.map((member) => member.name).join(", ")
        : `Group ${chat.id.slice(0, 4)}`;

    return {
      ...chat,
      name: chat.name || defaultName,
      members,
      messages: chatMap.get(chat.id)?.messages || []
    };
  });
}

export async function initializeStore() {
  await getDatabase();
}

export async function findSession(token) {
  if (!token) {
    return null;
  }

  const db = await getDatabase();
  const session = await db.collection("sessions").findOne({ token });
  if (!session) {
    return null;
  }

  const user = await db.collection("users").findOne({ id: session.userId });
  if (!user) {
    return null;
  }

  return { session, user: sanitizeUser(user) };
}

export async function signIn({ phoneNumber, name, inviteCode }) {
  const normalizedPhone = normalizePhone(phoneNumber);
  const trimmedName = String(name || "").trim();

  if (!normalizedPhone || !trimmedName) {
    throw new Error("Phone number and name are required.");
  }

  const db = await getDatabase();
  const users = db.collection("users");
  const sessions = db.collection("sessions");
  const invites = db.collection("inviteLinks");

  const inviter = inviteCode ? await invites.findOne({ code: inviteCode }) : null;
  let user = await users.findOne({ phoneNumber: normalizedPhone });
  let createdUserId = null;

  if (!user) {
    user = {
      id: uuidv4(),
      name: trimmedName,
      phoneNumber: normalizedPhone,
      invitedBy: inviter?.createdByUserId || null,
      createdAt: new Date().toISOString()
    };

    await users.insertOne(user);
    createdUserId = user.id;
  } else if (user.name !== trimmedName) {
    await users.updateOne({ id: user.id }, { $set: { name: trimmedName } });
    user.name = trimmedName;
  }

  const token = createSessionToken();
  await sessions.deleteMany({ userId: user.id });
  await sessions.insertOne({
    id: uuidv4(),
    userId: user.id,
    token,
    createdAt: new Date().toISOString()
  });

  return {
    token,
    user: sanitizeUser(user),
    chats: await listChatsForUser(user.id),
    createdUserId
  };
}

export async function listChatsForUser(userId) {
  const db = await getDatabase();
  const chats = await db.collection("chats").find({ memberIds: userId }).toArray();
  const decorated = await decorateChats(chats, userId, db);

  return decorated.sort((a, b) => {
    const aDate = a.messages.at(-1)?.createdAt || a.createdAt;
    const bDate = b.messages.at(-1)?.createdAt || b.createdAt;
    return new Date(bDate) - new Date(aDate);
  });
}

export async function listContactsForUser(userId) {
  const db = await getDatabase();
  const users = await db
    .collection("users")
    .find({ id: { $ne: userId } })
    .sort({ name: 1 })
    .toArray();

  return users.map(sanitizeUser);
}

export async function createInviteLink(userId, origin) {
  const db = await getDatabase();
  const invite = {
    id: uuidv4(),
    code: createInviteCode(),
    createdByUserId: userId,
    createdAt: new Date().toISOString()
  };

  await db.collection("inviteLinks").insertOne(invite);

  return {
    ...invite,
    url: `${origin}/?invite=${invite.code}`
  };
}

export async function getInvite(inviteCode) {
  const db = await getDatabase();
  const invite = await db.collection("inviteLinks").findOne({ code: inviteCode });
  if (!invite) {
    return null;
  }

  const inviter = await db.collection("users").findOne({ id: invite.createdByUserId });
  return {
    code: invite.code,
    createdAt: invite.createdAt,
    inviter: sanitizeUser(inviter)
  };
}

export async function createDirectChat(currentUserId, otherUserId) {
  const db = await getDatabase();
  const users = db.collection("users");
  const chats = db.collection("chats");

  const [currentUser, otherUser] = await Promise.all([
    users.findOne({ id: currentUserId }),
    users.findOne({ id: otherUserId })
  ]);

  if (!currentUser || !otherUser) {
    throw new Error("Both users must exist.");
  }

  const directKey = createDirectChatKey([currentUserId, otherUserId]);
  let chat = await chats.findOne({ type: "direct", directKey });

  if (!chat) {
    chat = {
      id: uuidv4(),
      type: "direct",
      name: "",
      memberIds: [currentUserId, otherUserId],
      directKey,
      createdBy: currentUserId,
      createdAt: new Date().toISOString()
    };

    await chats.insertOne(chat);
  }

  const [decoratedChat] = await decorateChats([chat], currentUserId, db);
  return decoratedChat;
}

export async function createGroupChat(currentUserId, name, memberIds) {
  const uniqueMemberIds = [...new Set([currentUserId, ...(memberIds || [])])];
  const trimmedName = String(name || "").trim();

  if (!trimmedName) {
    throw new Error("Group name is required.");
  }

  if (uniqueMemberIds.length < 2) {
    throw new Error("A group chat needs at least two members.");
  }

  const db = await getDatabase();
  const existingUsers = await db
    .collection("users")
    .find({ id: { $in: uniqueMemberIds } })
    .project({ id: 1 })
    .toArray();

  if (existingUsers.length !== uniqueMemberIds.length) {
    throw new Error("One or more selected users do not exist.");
  }

  const chat = {
    id: uuidv4(),
    type: "group",
    name: trimmedName,
    memberIds: uniqueMemberIds,
    createdBy: currentUserId,
    createdAt: new Date().toISOString()
  };

  await db.collection("chats").insertOne(chat);
  const [decoratedChat] = await decorateChats([chat], currentUserId, db);
  return decoratedChat;
}

export async function addMembersToGroup(currentUserId, chatId, memberIds) {
  const additions = [...new Set(memberIds || [])];
  const db = await getDatabase();
  const chats = db.collection("chats");
  const users = db.collection("users");

  const chat = await chats.findOne({ id: chatId });
  if (!chat) {
    throw new Error("Group chat not found.");
  }

  if (chat.type !== "group") {
    throw new Error("Members can only be added to group chats.");
  }

  if (!chat.memberIds.includes(currentUserId)) {
    throw new Error("You are not a member of this group.");
  }

  const existingUsers = await users.find({ id: { $in: additions } }).project({ id: 1 }).toArray();
  if (existingUsers.length !== additions.length) {
    throw new Error("One or more users could not be found.");
  }

  const nextMemberIds = [...new Set([...chat.memberIds, ...additions])];
  await chats.updateOne({ id: chatId }, { $set: { memberIds: nextMemberIds } });

  const updatedChat = { ...chat, memberIds: nextMemberIds };
  const [decoratedChat] = await decorateChats([updatedChat], currentUserId, db);
  return decoratedChat;
}

export async function createMessage(currentUserId, chatId, content) {
  const trimmedContent = String(content || "").trim();
  if (!trimmedContent) {
    throw new Error("Message content is required.");
  }

  const db = await getDatabase();
  const chat = await db.collection("chats").findOne({ id: chatId });
  if (!chat) {
    throw new Error("Chat not found.");
  }

  if (!chat.memberIds.includes(currentUserId)) {
    throw new Error("You are not allowed to send messages in this chat.");
  }

  const message = {
    id: uuidv4(),
    chatId,
    senderId: currentUserId,
    content: trimmedContent,
    createdAt: new Date().toISOString()
  };

  await db.collection("messages").insertOne(message);

  const sender = await db.collection("users").findOne({ id: currentUserId });
  return {
    ...message,
    sender: sanitizeUser(sender)
  };
}
