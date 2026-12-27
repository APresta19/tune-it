import { deleteGame, getAllGames } from "./liveGames.js";
import pool from "../db/pool.js";
import { getGameState } from "./gameState.js";

async function handlePlayerLeave(io, hostTokens, playerId, gameId)
{
    const allGames = getAllGames();
    const gameMemory = allGames[gameId];

    // Clear any pending disconnect timeout for this player
    if (gameMemory?.disconnectTimeouts?.[playerId]) {
        clearTimeout(gameMemory.disconnectTimeouts[playerId]);
        delete gameMemory.disconnectTimeouts[playerId];
    }

    // Delete the songs
    await pool.query(`DELETE FROM songs WHERE player_id = $1 AND game_id = $2`, [playerId, gameId]);

    // Delete the player
    await pool.query(`DELETE FROM players WHERE player_id = $1`, [playerId]);

    if (!gameMemory) {
        return;
    }

    delete gameMemory.players[playerId];
    delete gameMemory.guesses?.[playerId];
    gameMemory.who_guessed = Object.keys(gameMemory.guesses || {});

    // No players left
    if (Object.keys(gameMemory.players).length === 0)
    {
        console.log("No players left. Destroying game.");
        if (gameMemory.cleanupTimeout) {
            clearTimeout(gameMemory.cleanupTimeout);
            gameMemory.cleanupTimeout = null;
        }
        await pool.query(`DELETE FROM games WHERE game_id = $1`, [gameId]);
        delete hostTokens[gameId];
        deleteGame(gameId);
        return;
    }

    // Update game state
    const gameState = await getGameState(gameId);
    io.to(`game:${gameId}`).emit("gameState", gameState);
}

export { handlePlayerLeave };