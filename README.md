# CoolChat

CoolChat is a full-stack starter for a phone-first real-time chat app built with React, Node.js, Express, and Socket.IO.

## Features

- Sign in with a phone number and display name
- Invite new users with a shareable invite link
- Start direct chats between users
- Create group chats and add more members later
- Send real-time messages with typing indicators
- Persist app data in MongoDB

## Project structure

```text
coolChat/
  client/   React + Vite frontend
  server/   Express + Socket.IO backend
```

## Quick start

1. Install dependencies:

```powershell
npm.cmd install
npm.cmd --prefix server install
npm.cmd --prefix client install
```

2. Create a MongoDB database and set backend environment variables.

You can use MongoDB Atlas for this. Then create `server/.env` with values like:

```env
MONGODB_URI=mongodb+srv://<username>:<password>@<cluster-url>/coolchat?retryWrites=true&w=majority
MONGODB_DB_NAME=coolchat
CLIENT_URL=http://localhost:5173
CORS_ORIGIN=http://localhost:5173
```

3. Optionally create `client/.env` for local frontend configuration:

```env
VITE_API_BASE=http://localhost:4000/api
VITE_SOCKET_BASE=http://localhost:4000
```

4. Run the backend:

```powershell
npm.cmd --prefix server run dev
```

5. In another terminal, run the frontend:

```powershell
npm.cmd --prefix client run dev
```

6. Open the local app shown by Vite, usually `http://localhost:5173`.

## Important note about auth

This starter uses phone numbers as the user identity, but it does **not** send an SMS OTP yet. For production, you should add phone verification with a provider such as Twilio, MessageBird, Vonage, or Firebase Auth.

## Deployment

### Backend on Render

Create a Render Web Service pointing at the `server` directory.

- Build command: `npm install`
- Start command: `npm start`
- Required environment variables:
  - `MONGODB_URI`
  - `MONGODB_DB_NAME`
  - `CLIENT_URL`
  - `CORS_ORIGIN`

Example production values:

```env
MONGODB_URI=mongodb+srv://<username>:<password>@<cluster-url>/coolchat?retryWrites=true&w=majority
MONGODB_DB_NAME=coolchat
CLIENT_URL=https://your-netlify-site.netlify.app
CORS_ORIGIN=https://your-netlify-site.netlify.app
```

### Frontend on Netlify

This repo includes a root `netlify.toml` configured for the `client` app.

Set these Netlify environment variables:

- `VITE_API_BASE=https://your-render-service.onrender.com/api`
- `VITE_SOCKET_BASE=https://your-render-service.onrender.com`

After that, Netlify can build the Vite app directly from the repo.

## Suggested next upgrades

- Add SMS OTP verification for sign-in
- Add delivery receipts, read receipts, and media uploads
- Add role controls for group admins
- Add message pagination for large conversations
