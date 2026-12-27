import express from "express";
import querystring from "querystring";
import cors from "cors";
import dotenv from "dotenv";
import fetch from "node-fetch";
import http from "http";
import pool from "./db/pool.js";
import { Server } from "socket.io";
import userRoute from "./routes/userRoute.js";
import spotifyRoute from "./routes/spotifyRoute.js";
import gameRoute from "./routes/gameRoute.js";
import { getGameState } from "./services/gameState.js";
import { PHASES, getOrCreateGame, getGame, deleteGame, getAllGames } from "./services/liveGames.js";
import { handlePlayerLeave } from "./services/handlePlayerLeave.js";
import { resumeToPipeableStream } from "react-dom/server";
import shuffleArray from "./services/shuffleArray.js";
import { clearSpotifyPlaylist } from "./services/spotifyService.js";

// Load env
dotenv.config();

const app = express();
const client_id = process.env.SPOTIFY_CLIENT_ID;
//const redirect_uri = `${process.env.VITE_API_URL}/callback`;
const redirect_uri = process.env.SPOTIFY_REDIRECT_URI;
const DISCONNECT_GRACE_MS = 60000;
const POST_GAME_CLEANUP_MS = 30 * 60 * 1000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cors());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: true,
    methods: ["GET", "POST"],
    credentials: true
  },
});

app.use((req, res, next) => {
  // Attach io to routes
  req.io = io;
  next();
});

// The DB CANNOT handle live games
// So, we can create a memory object to make sure socket connection is good
io.on("connection", (socket) => {
  console.log("Connected user: ", socket.id);

  socket.on("joinGame", async ({ gameId, playerId, playerName }) => { 
    const gameMemory = getOrCreateGame(gameId);
    console.log(gameMemory);
    console.log("joinGame event fired.")
    console.log("gameId:", gameId);
    console.log("playerId:", playerId);

    if (!gameId || !playerId) {
      socket.emit("error", "Missing gameId or playerId");
      return;
    }

    // Verify player again
    const playerQuery = await pool.query(
      `
      SELECT player_id, player_name
      FROM players
      WHERE player_id = $1 AND game_id = $2
    `,
      [playerId, gameId],
    );

    if (playerQuery.rows.length === 0) {
      socket.emit("error", "Invalid player");
      return;
    }

    if (gameMemory.phase !== PHASES.LOBBY && !gameMemory.players[playerId]) {
      socket.emit("error", "Game already started");
      return;
    }

    // Cancel pending disconnect cleanup if the player reconnected in time
    if (gameMemory.disconnectTimeouts[playerId]) {
      clearTimeout(gameMemory.disconnectTimeouts[playerId]);
      delete gameMemory.disconnectTimeouts[playerId];
      console.log(`Player ${playerId} reconnected within grace period.`);
    }

    const existingPlayer = gameMemory.players[playerId];
    gameMemory.players[playerId] = {
      socketId: socket.id,
      playerId,
      songsAdded: existingPlayer?.songsAdded || {},
      createdAt: existingPlayer?.createdAt || Date.now(),
    };

    const game = await getGameState(gameId);

    // Store metadata
    socket.gameId = gameId;
    socket.playerId = playerId;

    // Preserve existing score on rejoin/refresh
    if (gameMemory.scores[playerId] === undefined) {
      gameMemory.scores[playerId] = 0;
    }

    socket.join(`game:${gameId}`);
    io.to(`game:${gameId}`).emit("gameState", { ...game, scores: gameMemory.scores }); // send to everyone (instead of socket.to)

    if (gameMemory.phase === PHASES.PLAYING) {
      console.log("Current song: ", gameMemory.currentSong);
      socket.emit("playSong", { 
        gameId,
        song: gameMemory.currentSong, 
        songIndex: gameMemory.currentSongIndex,
        myGuess: gameMemory.guesses[playerId] ?? null,
      });
    }
  });

  socket.on("startGame", async ({ gameId, playerId }) => {
    const gameMemory = getOrCreateGame(gameId);
    
    gameMemory.phase = PHASES.SELECTING;
    io.to(`game:${gameId}`).emit("gameStarted");

    const game = await getGameState(gameId);
    console.log("Game state: ", game);
    io.to(`game:${gameId}`).emit("gameState", {...game, phase: PHASES.SELECTING});
  });

  socket.on("playAgain", async ({ gameId, playerId }) => {
    if (!gameId || !playerId) {
      socket.emit("error", "Missing gameId or playerId");
      return;
    }

    const playerQuery = await pool.query(
      `
      SELECT player_id
      FROM players
      WHERE player_id = $1 AND game_id = $2
      `,
      [playerId, gameId],
    );

    if (playerQuery.rows.length === 0) {
      socket.emit("error", "Invalid player");
      return;
    }

    const gameMemory = getGame(gameId);
    if (!gameMemory) {
      socket.emit("error", "Game session expired. Please create a new game.");
      return;
    }

    // Ignore duplicate concurrent playAgain clicks once the lobby reset starts/finishes
    if (gameMemory.phase !== PHASES.FINISHED) {
      return;
    }

    if (gameMemory.cleanupTimeout) {
      clearTimeout(gameMemory.cleanupTimeout);
      gameMemory.cleanupTimeout = null;
    }

    const playlistQuery = await pool.query(`SELECT playlist_id FROM games WHERE game_id = $1`, [gameId]);
    const playlistId = playlistQuery.rows[0]?.playlist_id;
    const token = hostTokens[gameId]?.access_token;

    if (playlistId) {
      try {
        await clearSpotifyPlaylist(token, playlistId);
      } catch (err) {
        console.error("Cannot clear Spotify playlist for replay:", err);
        socket.emit("error", err.status === 401 ? "Spotify session expired" : "Could not clear Spotify playlist");
        return;
      }
    }

    await pool.query(`DELETE FROM songs WHERE game_id = $1`, [gameId]);

    gameMemory.phase = PHASES.LOBBY;
    gameMemory.currentSongIndex = 0;
    gameMemory.currentSong = null;
    gameMemory.currentRound = 0;
    gameMemory.correctPlayer = null;
    gameMemory.who_guessed = [];
    gameMemory.guesses = {};
    gameMemory.roundRevealed = false;
    gameMemory.queue = [];
    gameMemory.playedSongs = [];
    gameMemory.scores = {};

    for (const pid of Object.keys(gameMemory.players)) {
      gameMemory.players[pid].songsAdded = {};
      gameMemory.scores[pid] = 0;
    }

    const game = await getGameState(gameId);
    io.to(`game:${gameId}`).emit("playAgain");
    io.to(`game:${gameId}`).emit("gameState", { ...game, phase: PHASES.LOBBY });
  });

  socket.on("submitSongs", async ({ gameId, playerId }) => {
    const gameMemory = getOrCreateGame(gameId);
    console.log("Player ", playerId, " is trying to start game: ", gameId);

    if (!gameMemory)
    { 
      console.log("No game memory obj.");
      return; 
    }

    if (gameMemory.phase === PHASES.PLAYING || gameMemory.phase === PHASES.FINISHED) {
      console.log("Game is already in progress or finished.");
      return;
    }

    // Get all songs per player
    const result = await pool.query(`
      SELECT player_id, COUNT(*) AS song_count
      FROM songs
      WHERE game_id = $1
      GROUP BY player_id
    `, [gameId]);

    console.log("Result: ", result.rows);
    const numSongs = Number(gameMemory.songAmountToAdd);
    for (const pid in gameMemory.players)
    {
      console.log("Result rows: ", result.rows);
      const playerSongs = result.rows.find(row => row.player_id == pid);
      console.log(pid, " id songs: ", playerSongs);
      if(!playerSongs || Number(playerSongs.song_count) !== numSongs)
      {
        console.log("A player doesn't have enough songs.")
        socket.emit("error", "A player doesn't have enough songs.")
        return;
      }
    }

    // Set the queue
    const queueQuery = await pool.query(`
      SELECT song_id, player_id, track_uri, track_name, track_artist, duration_ms, image_url
      FROM songs
      WHERE game_id = $1
      `, [gameId]);

    // Set the live object attributes
    gameMemory.queue = shuffleArray(queueQuery.rows);
    gameMemory.phase = PHASES.PLAYING;

    // just make sure
    gameMemory.currentSongIndex = 0;
    gameMemory.currentRound = 0;
    gameMemory.who_guessed = [];
    gameMemory.guesses = {};
    gameMemory.roundRevealed = false;
    gameMemory.playedSongs = [];

    const curSong = gameMemory.queue[gameMemory.currentSongIndex];
    gameMemory.currentSong = curSong;
    gameMemory.correctPlayer = curSong.player_id;

    const game = await getGameState(gameId);
    console.log("Game state after submission: ", game);
    io.to(`game:${gameId}`).emit("gameState", game);

    const room = io.sockets.adapter.rooms.get(`game:${gameId}`);
    console.log("Room members:", room);
    io.to(`game:${gameId}`).emit("playSong", { gameId, song: gameMemory.currentSong, songIndex: gameMemory.currentSongIndex });
  });

  socket.on("submitGuess", async ({ gameId, playerId, guessedPlayerId }) => {
    const gameMemory = getOrCreateGame(gameId);

    if (gameMemory.phase !== PHASES.PLAYING || gameMemory.roundRevealed) {
      return;
    }

    if (!gameMemory.players[playerId]) {
      socket.emit("error", "Player doesn't exist.");
      return;
    }

    // Prevent duplicate guesses from the same player
    if (Object.prototype.hasOwnProperty.call(gameMemory.guesses, playerId)) {
      console.log("Duplicate guess ignored for player:", playerId);
      return;
    }

    const totalPlayers = Object.keys(gameMemory.players).length;
    // Prevent self-guessing when there is more than 1 player (keeps solo testing working)
    if (totalPlayers > 1 && guessedPlayerId === playerId) {
      socket.emit("error", "You cannot guess yourself.");
      return;
    }
    
    // Store guess in map (and keep who_guessed synced)
    gameMemory.guesses[playerId] = guessedPlayerId;
    gameMemory.who_guessed = Object.keys(gameMemory.guesses);

    console.log("submitGuess received. who_guessed:", gameMemory.who_guessed.length, "players:", totalPlayers);

    // Calculate scores
    if (gameMemory.scores[playerId] === undefined) {
      gameMemory.scores[playerId] = 0;
    }
    const isRight = guessedPlayerId === gameMemory.correctPlayer;
    gameMemory.scores[playerId] = isRight ? gameMemory.scores[playerId] + 1 : gameMemory.scores[playerId];
    console.log("Score: ", gameMemory.scores[playerId]);

    if (gameMemory.who_guessed.length >= totalPlayers && !gameMemory.roundRevealed)
    {
      gameMemory.roundRevealed = true;
      console.log("roundResult triggered");
      const game = await getGameState(gameId);
      const curSong = gameMemory.currentSong;

      if (curSong && !gameMemory.playedSongs.some((s) => s.song_index === gameMemory.currentSongIndex)) {
        const addedByPlayer = game.players.find((p) => p.player_id === gameMemory.correctPlayer);
        gameMemory.playedSongs.push({
          song_id: curSong.song_id,
          track_uri: curSong.track_uri,
          track_name: curSong.track_name,
          track_artist: curSong.track_artist,
          image_url: curSong.image_url,
          duration_ms: curSong.duration_ms,
          added_by_id: gameMemory.correctPlayer,
          added_by_name: addedByPlayer?.player_name || "Unknown",
          song_index: gameMemory.currentSongIndex,
          round_number: gameMemory.currentSongIndex + 1,
        });
      }

      io.to(`game:${gameId}`).emit("roundResult", { 
        gameId,
        correct_player: gameMemory.correctPlayer,
        scores: gameMemory.scores,
        playedSongs: gameMemory.playedSongs,
      })

      io.to(`game:${gameId}`).emit("gameState", {
        ...game,
        playedSongs: gameMemory.playedSongs,
        scores: gameMemory.scores,
      });
      setTimeout(async () => await nextSong(gameId), 3000);
    }
  });

  socket.on("leaveGame", async ({ gameId, playerId }) => {
    const gameMemory = getOrCreateGame(gameId);
    console.log("Socket connected?", socket.connected);
    console.log("Socket ID:", socket.id);
    console.log("Rooms before leaving:", socket.rooms);
    
    console.log(playerId, " is leaving the game.");
    if (!gameMemory || !gameMemory.players[playerId])
    {
      socket.emit("error", "Player is not in game.");
      return;
    }

    // Player leave
    handlePlayerLeave(io, hostTokens, playerId, gameId);
    socket.leave(`game:${gameId}`);

    console.log("Rooms after leaving:", socket.rooms);
    console.log("Live game players after delete:", gameMemory.players);

    const game = await getGameState(gameId);
    io.to(`game:${gameId}`).emit("gameState", game);
  });

  socket.on("disconnect", () => {
    console.log("Socket disconnected.");

    const { gameId, playerId } = socket;

    if (!gameId || !playerId)
    {
      console.error("Missing gameId or playerId");
      return;
    }

    const gameMemory = getGame(gameId);
    if (!gameMemory || !gameMemory.players[playerId]) {
      return;
    }

    // If this player already reconnected on a newer socket, ignore the old socket disconnect
    if (gameMemory.players[playerId].socketId !== socket.id) {
      return;
    }

    if (gameMemory.disconnectTimeouts[playerId]) {
      clearTimeout(gameMemory.disconnectTimeouts[playerId]);
    }

    const disconnectedSocketId = socket.id;
    console.log(`Starting ${DISCONNECT_GRACE_MS / 1000}s reconnect grace period for player ${playerId}`);

    gameMemory.disconnectTimeouts[playerId] = setTimeout(async () => {
      const currentGame = getGame(gameId);
      if (!currentGame) return;

      const playerEntry = currentGame.players[playerId];
      // Player already reconnected on a new socket
      if (!playerEntry || playerEntry.socketId !== disconnectedSocketId) return;

      delete currentGame.disconnectTimeouts[playerId];

      // Only delete the Spotify playlist if the last player truly leaves and savePlaylist is false
      const isLastPlayer = Object.keys(currentGame.players).length <= 1;
      if (isLastPlayer && !currentGame.savePlaylist) {
        try {
          const playlistQuery = await pool.query(`SELECT playlist_id FROM games WHERE game_id = $1`, [gameId]);
          const playlistId = playlistQuery.rows[0]?.playlist_id;
          const token = hostTokens[gameId]?.access_token;
          if (token && playlistId) {
            await fetch(`https://api.spotify.com/v1/playlists/${playlistId}/followers`, {
              method: "DELETE",
              headers: { Authorization: `Bearer ${token}` }
            });
          }
        } catch (err) {
          console.error("Failed to delete Spotify playlist after disconnect:", err);
        }
      }

      await handlePlayerLeave(io, hostTokens, playerId, gameId);
    }, DISCONNECT_GRACE_MS);
  });
});

async function nextSong(gameId)
{
  const gameMemory = getOrCreateGame(gameId);
  console.log("Switching to next song.");
  gameMemory.who_guessed = [];
  gameMemory.guesses = {};
  gameMemory.roundRevealed = false;

  // Update current song index
  gameMemory.currentSongIndex++;
  const nextSong = gameMemory.queue[gameMemory.currentSongIndex];

  // If last song --> roundOver
  // If not --> playSong(nextSong, nextSongIndex)
  if(!nextSong)
  {
    console.log("No next song.");
    gameMemory.phase = PHASES.FINISHED;
    io.to(`game:${gameId}`).emit("roundFinished", {
      gameId,
      scores: gameMemory.scores,
      playedSongs: gameMemory.playedSongs,
    });

    const game = await getGameState(gameId);
    io.to(`game:${gameId}`).emit("gameState", game);

    if (gameMemory.cleanupTimeout) {
      clearTimeout(gameMemory.cleanupTimeout);
    }

    gameMemory.cleanupTimeout = setTimeout(() => {
      const currentGame = getGame(gameId);
      if (!currentGame || currentGame.phase !== PHASES.FINISHED) return;

      delete hostTokens[gameId];
      deleteGame(gameId);
      pool.query(`DELETE FROM games WHERE game_id = $1`, [gameId]).catch((err) => {
        console.error("Post-game cleanup DB delete failed:", err);
      });
    }, POST_GAME_CLEANUP_MS);
    return;
  }
  else
  {
    gameMemory.currentSong = nextSong;
    gameMemory.correctPlayer = nextSong.player_id;
    io.to(`game:${gameId}`).emit("playSong", { 
      gameId,
      song: nextSong,
      songIndex: gameMemory.currentSongIndex
    });
  }
}

const hostTokens = {};
let access_token = null;
app.get("/api/callback", async (req, res) => {
  const code = req.query.code || null;

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: code,
    redirect_uri: redirect_uri,
    client_id: client_id,
    client_secret: process.env.SPOTIFY_CLIENT_SECRET,
  });

  const response = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });

  const data = await response.json();
  console.log("Tokens received:", data);
  access_token = data.access_token;
  if (!access_token) {
    return res.status(401).json({ error: "Not authenticated" });
  }

  // Redirect to frontend with access token
  const FRONTEND_URL = process.env.VITE_FRONTEND_URL;
  res.redirect(`${FRONTEND_URL}/create?access_token=${data.access_token}`);
});

app.get("/api/login", (req, res) => {
  const state = Math.random().toString(36).substring(2, 15);
  const scope = [
    "user-read-email",
    "user-read-private",
    "playlist-modify-public",
    "playlist-modify-private",
    "streaming",
    "user-modify-playback-state",
    "user-read-playback-state",
  ].join(" ");

  console.log("Redirecting to Spotify for authentication...");
  console.log({ state, scope });
  console.log({ client_id, redirect_uri });
  res.redirect(
    "https://accounts.spotify.com/authorize?" +
      querystring.stringify({
        response_type: "code",
        client_id: client_id,
        scope: scope,
        redirect_uri: redirect_uri,
        state: state,
      }),
  );
});

app.use(
  "/api/users",
  (req, res, next) => {
    req.hostTokens = hostTokens;
    next();
  },
  userRoute,
);

app.use(
  "/api/spotify",
  (req, res, next) => {
    req.hostTokens = hostTokens;
    next();
  },
  spotifyRoute,
);

app.use(
  "/api/game",
  (req, res, next) => {
    req.hostTokens = hostTokens;
    next();
  },
  gameRoute,
);

app.get("/api/health", (req, res) => res.send("ok"));

server.listen(process.env.PORT || 3001, () => {
  console.log(`HTTP + Socket.io server running on localhost:${process.env.PORT || 3001}`);
});
