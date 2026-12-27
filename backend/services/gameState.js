import pool from '../db/pool.js'
import { getOrCreateGame } from '../services/liveGames.js';

export async function getGameState(gameId)
{
    const gameObjQuery = await pool.query(`
        SELECT game_id, game_name, game_desc, playlist_id, room_code
        FROM games
        WHERE game_id = $1
        `, [gameId]);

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

    const gameMemory = getOrCreateGame(gameId);

    return {
        game: gameObjQuery.rows[0],
        players: playersListQuery.rows,
        songs: songsListQuery.rows,
        phase: gameMemory.phase,
        songAmountToAdd: gameMemory.songAmountToAdd,
        currentSongIndex: gameMemory.currentSongIndex,
        currentSong: gameMemory.currentSong,
        playedSongs: gameMemory.playedSongs || [],
        totalSongs: gameMemory.queue?.length || 0,
        scores: gameMemory.scores || {},
    }
}