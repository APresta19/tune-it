import express from "express";
import { createSpotifyPlaylist, addSpotifySongToPlaylist } from "../services/spotifyService.js";
import pool from "../db/pool.js";
import { getOrCreateGame, getGame, PHASES } from "../services/liveGames.js";
import { getGameState } from "../services/gameState.js";

const router = express.Router();
/*
Lobby
    Players join
    Songs added
Start Game
Playback
    Shuffle, play song
    Player make guess
    Guess is revealed
    Scores updated
    (Next round?)
Leaderboard

maybe fix duplication later
*/

function createRoomCode(length = 6)
{
    const charList = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let code = "";
    for (let i = 0; i < length; i++)
    {
        code += charList[Math.floor(Math.random() * charList.length)]; 
    }
    return code;
}

router.post("/create", async (req, res) => {
    // Create a game --> marked as host

    const { hostName, gameName, gameDescription, access_token, savePlaylist, songAmountToAdd, promptMode } = req.body;
    console.log("Song amount on creation: ", songAmountToAdd);

    if(!hostName) { 
        return res.status(400).send("No hostname provided.")
    }
    if(!gameDescription) {
        return res.status(400).send("No description provided.")
    }
    const requestedSongAmount = Number(songAmountToAdd);
    if (!Number.isInteger(requestedSongAmount) || requestedSongAmount < 1 || requestedSongAmount > 99) {
        return res.status(400).send("Invalid number of songs (1-99 only)");
    }

    try 
    {
        // Token validation and playlist creation
        let playlist;
        try {
            console.log("Token status: ", access_token);
            playlist = await createSpotifyPlaylist(access_token, gameName, gameDescription, false);
        } catch (spotifyErr) {
            // Check if Spotify returned a 401
            if(spotifyErr.status === 401)
            {
                return res.status(401).json({ error: "Spotify session expired" });
            }
        }
        console.log("Access token successful.");

        // Save game to DB
        // We need to allow room codes to be tried until it works
        let roomCode;
        let result;
        while (true)
        {
            try {
                roomCode = createRoomCode();
                result = await pool.query(`INSERT INTO games(game_name, game_desc, room_code) 
                                   VALUES ($1, $2, $3)
                                   RETURNING game_id, game_name, game_desc, created_at`, 
                                   [gameName, gameDescription, roomCode]);
                break;
            } catch (err) {
                if (err.code !== "23505") throw err; // unique DB constraint
            }
        }
        
        // Return response
        const game = result.rows[0]; // Creating one game at a time so we can just grab the first row
        req.hostTokens[game.game_id] = { access_token };
        const gameMemory = getOrCreateGame(game.game_id);
        gameMemory.savePlaylist = savePlaylist;
        gameMemory.songAmountToAdd = requestedSongAmount;
        gameMemory.promptMode = promptMode;


        // Create playlist
        //const playlist = await createSpotifyPlaylist(access_token, gameName, gameDescription, false);
        await pool.query(`UPDATE games SET playlist_id = $1 WHERE game_id = $2`, [playlist.id, game.game_id]);

        // Insert host into game
        const playerQuery = await pool.query(`
            INSERT INTO players (player_name, game_id, is_host)
            VALUES ($1, $2, $3)
            RETURNING player_id, player_name, is_host
            `, [hostName, game.game_id, true]);

        console.log("Host: ", playerQuery.rows[0]);
        console.log("Game: ", game);
        res.status(201).json({game, host: playerQuery.rows[0]});

    } catch (err)
    {
        console.error("Cannot create game", err);
        res.status(500).send("Internal server error");
    }

});

router.post("/:gameId/join", async (req, res) => {
    // Validate data
    const { playerName } = req.body;
    const gameId = req.params.gameId;
    if (!playerName) { return res.status(400).send("No player name provided."); }

    try {
        // Insert player into players table
        const result = await pool.query(`INSERT INTO players (player_name, game_id)
                                         VALUES ($1, $2)
                                         RETURNING *`, [playerName, gameId]);
        // Retrieve player list with the given game id
        const playerList = await pool.query(`SELECT player_name FROM players
                                             WHERE game_id = $1`, [gameId]);
        console.log(playerName, " joined: ", result.rows[0])
        const playerNames = playerList.rows.map(player => player.player_name);
        res.status(201).json({ players: playerNames });
    } catch (err) {
        console.log("Cannot join game, ", err);
        res.status(500).send("Internal server error.");
    }
});

router.post("/:gameId/add-songs", async (req, res) => {
    const { gameId } = req.params;
    const { playerId, tracks } = req.body;
    const token = req.hostTokens[gameId]?.access_token;
    console.log("tracks being sent:", tracks);

    const trackUris = tracks.map(track => track.uri);
    const trackNames = tracks.map(track => track.title);
    const trackArtists = tracks.map(track => track.artist);

    if (!playerId || !trackUris || !Array.isArray(trackUris)) { return res.status(400).send("Missing playerId or tracks"); }
    
    if (!trackNames || !Array.isArray(trackNames) || !trackArtists || !Array.isArray(trackArtists)) { return res.status(400).send("Missing trackNames or trackArtists"); }
    
    const gameMemory = getOrCreateGame(gameId) || {};
    const numberOfSongs = Number(gameMemory.songAmountToAdd);
    const isPromptMode = gameMemory.promptMode;
    console.log("Track uri length: ", trackUris.length);
    console.log("Number of songs: ", numberOfSongs);
    console.log("Is prompt mode? ", isPromptMode);
    if (trackUris.length !== trackNames.length || trackUris.length !== trackArtists.length || trackUris.length !== numberOfSongs)
    {
        return res.status(400).send("Track length mismatch.");
    }

    // Ensure player hasn't already enough songs
    const existingSongsQuery = await pool.query(`
        SELECT song_id FROM songs WHERE game_id = $1 AND player_id = $2
    `, [gameId, playerId]);

    const attemptedSongAmount = tracks.length;
    const songAmountToAdd = gameMemory.songAmountToAdd;
    console.log("Songs query: ", existingSongsQuery);
    if (existingSongsQuery.rows.length + attemptedSongAmount > songAmountToAdd)
    {
        res.status(409).send("Adding too many songs.");
        return;
    }

    try {
        // Get playlist from game
        const gameQuery = await pool.query(`
            SELECT playlist_id FROM games
            WHERE game_id = $1 
            `, [gameId]);

        // Check if the game exists
        if(gameQuery.rows.length <= 0)
        {
            return res.status(404).send("Game not found");
        }
        const playlistId = gameQuery.rows[0].playlist_id;

        // Get the player with the given player id and game id
        const playerQuery = await pool.query(`
            SELECT player_id FROM players WHERE player_id = $1 AND game_id = $2
            `, [playerId, gameId]);
        
        // Check if player adding the song is in the game
        if(playerQuery.rows.length <= 0)
        {
            return res.status(403).send("Player is not in game");
        }

        // Insert tracks into DB
        await pool.query("BEGIN"); // these ensure all tracks are added (or not)
        for (const track of tracks)
        {
            await pool.query(`
                INSERT INTO songs (game_id, player_id, track_uri, track_name, track_artist, duration_ms, image_url)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
            `, [gameId, playerId, track.uri, track.title, track.artist, track.duration_ms, track.image_url])
        }
        await pool.query("COMMIT");

        // Add song to spotify playlist
        console.log("Addings songs to Spotify Playlist: ", trackUris);
        console.log("access_token call:", token);
        await addSpotifySongToPlaylist(token, trackUris, playlistId);

        // Fire event to room
        const room = `game:${gameId}`;
        req.io.to(room).emit("songAdded", { playerId, trackUris });
        const updatedGameState = await getGameState(gameId);
        req.io.to(room).emit("gameState", updatedGameState);

        res.status(201).send("Song added");

    } catch(err) {
        await pool.query("ROLLBACK");
        console.error("Cannot add song: ", err);
        res.status(500).send("Internal server error.");
    }
});

router.get("/:gameId/songs/:playerId", async (req, res) => {
    const { gameId, playerId } = req.params;

    if (!gameId || !playerId) { 
        return res.status(400).send("Missing gameId or playerId");
    }

    try {
        const playerSongQuery = await pool.query(`
            SELECT players.player_id, players.player_name, songs.song_id, songs.track_uri
            FROM players LEFT JOIN songs USING (player_id)
            WHERE players.game_id = $1 AND players.player_id = $2
            `, [gameId, playerId]);
        if (playerSongQuery.rows.length === 0)
        {
            return res.status(403).send("Player songs cannot be found.");
        }

        const playerSongs = playerSongQuery.rows.map(row => ({
            songId: row.song_id,
            trackUri: row.track_uri
        }));

        res.status(200).json(playerSongs);
    } catch (err) {
        console.error("Player songs cannot be found: ", err);
        res.status(500).send("Internal server error");
    }
})

router.post("/:gameId/start", async (req, res) => {
    const { gameId } = req.params;

    try {
        const gameQuery = await pool.query(`SELECT * FROM games WHERE game_id = $1`, [gameId]);
        if (gameQuery.rows.length === 0) return res.status(404).send("Game not found");

        const playersQuery = await pool.query(`SELECT player_id FROM players WHERE game_id = $1`, [gameId]);
        if (playersQuery.rows.length === 0) return res.status(400).send("No players in the game");

        const songsQuery = await pool.query(`SELECT song_id FROM songs WHERE game_id = $1`, [gameId]);
        if (songsQuery.rows.length === 0) return res.status(400).send("No songs in the game");

        res.status(200).send("Game started");
    } catch (err) {
        console.error("Cannot start game:", err);
        res.status(500).send("Internal server error");
    }
});

router.get("/:gameId/state", async (req, res) => {
    const { gameId } = req.params;

    try {
        const gameObjQuery = await pool.query(`
            SELECT game_id, game_name, game_desc, playlist_id, room_code
            FROM games
            WHERE game_id = $1
            `, [gameId]);

        if(gameObjQuery.rows.length <= 0) { return res.status(404).send("Game cannot be found") }

        const playersListQuery = await pool.query(`
            SELECT player_id, player_name
            FROM players
            WHERE game_id = $1
            `, [gameId])
        
        const songsListQuery = await pool.query(`
            SELECT song_id, player_id, track_uri, track_name, track_artist, duration_ms, image_url
            FROM songs
            WHERE game_id = $1
            `, [gameId]);
        
        const gameState = {
            game: gameObjQuery.rows[0],
            players: playersListQuery.rows,
            songs: songsListQuery.rows,
        }

        const gameMemory = getOrCreateGame(gameId) || {};

        res.status(200).json({
            ...gameState,
            phase: gameMemory.phase,
            currentSongIndex: gameMemory.currentSongIndex,
            currentSong: gameMemory.queue ? gameMemory.queue[gameMemory.currentSongIndex] : null,
            songAmountToAdd: gameMemory.songAmountToAdd,
            currentRound: gameMemory.currentRound,
            totalRounds: gameMemory.totalRounds,
            playedSongs: gameMemory.playedSongs || [],
            totalSongs: gameMemory.queue?.length || 0
            //leaderboard, votes
        })
    } catch (err)
    {
        console.error("Game state cannot be found: ", err);
        res.status(500).send("Internal server error");
    }

});

router.post("/join-by-code", async (req, res) => {
    const { roomCode, playerName } = req.body;
    const trimmedName = playerName?.trim();
    const normalizedCode = roomCode?.trim().toUpperCase();

    if (!normalizedCode || !trimmedName) { return res.status(400).send("Missing roomCode or playerName"); }

    try {
        // Get gameId from DB
        const gameFromRoomQuery = await pool.query(`
            SELECT game_id FROM games WHERE UPPER(room_code) = $1
            `, [normalizedCode]);
        if (gameFromRoomQuery.rows.length === 0) { return res.status(404).send("Cannot get gameId from room"); }

        const gameId = gameFromRoomQuery.rows[0].game_id;
        const gameMemory = getGame(gameId);
        const phase = gameMemory?.phase || PHASES.LOBBY;

        // Check if this player already exists in the game (supports easy rejoin)
        const existingPlayerQuery = await pool.query(
            `SELECT player_id, player_name, is_host FROM players WHERE game_id = $1 AND LOWER(player_name) = LOWER($2)`,
            [gameId, trimmedName]
        );

        if (existingPlayerQuery.rows.length > 0) {
            const existingPlayer = existingPlayerQuery.rows[0];
            const playerList = await pool.query(
                `SELECT player_name FROM players WHERE game_id = $1`,
                [gameId]
            );
            const playerNames = playerList.rows.map(player => player.player_name);
            return res.status(200).json({
                gameId,
                playerId: existingPlayer.player_id,
                playerName: existingPlayer.player_name,
                isHost: existingPlayer.is_host,
                players: playerNames,
                phase,
                rejoined: true,
            });
        }

        if (phase === PHASES.PLAYING || phase === PHASES.FINISHED) {
            return res.status(403).send("Game already started");
        }

        // Insert new player into players table
        const result = await pool.query(`INSERT INTO players (player_name, game_id)
                                         VALUES ($1, $2)
                                         RETURNING *`, [trimmedName, gameId]);
        // Retrieve player list with the given game id
        const playerList = await pool.query(`SELECT player_name FROM players
                                             WHERE game_id = $1`, [gameId]);
        console.log(trimmedName, " joined: ", result.rows[0])
        const playerNames = playerList.rows.map(player => player.player_name);
        res.status(201).json({
            gameId,
            playerId: result.rows[0].player_id,
            playerName: result.rows[0].player_name,
            isHost: result.rows[0].is_host,
            players: playerNames,
            phase,
            rejoined: false,
        });
    } catch (err) {
        console.error("Error joining room by code.", err);
        res.status(500).send("Internal server error");
    }

});


export default router;
