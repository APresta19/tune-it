import { useEffect, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { getSocket } from "../../backend/services/socket.js";
import SongTracker from "./SongTracker";
import "../css/Leaderboard.css";

function Leaderboard() 
{
    const socket = getSocket();
    const navigate = useNavigate();
    const { state } = useLocation();
    const { gameId } = useParams();

    const [scores, setScores] = useState(state?.scores || {});
    const [players, setPlayers] = useState(state?.players || []);
    const [playedSongs, setPlayedSongs] = useState(state?.playedSongs || []);
    const [restarting, setRestarting] = useState(false);
    const [error, setError] = useState(null);

    const rankedPlayers = [...players].sort((a, b) => {
        const scoreDiff = (scores[b.player_id] || 0) - (scores[a.player_id] || 0);
        if (scoreDiff !== 0) return scoreDiff;
        return a.player_name.localeCompare(b.player_name);
    });

    useEffect(() => {
        const playerId = localStorage.getItem("playerId");
        const playerName = localStorage.getItem("playerName");

        const join = () => {
            if (playerId) {
                socket.emit("joinGame", { gameId, playerId, playerName });
            }
        };

        const handleGameState = (gameState) => {
            if (gameState?.game?.game_id && String(gameState.game.game_id) !== String(gameId)) return;
            if (Array.isArray(gameState?.players) && gameState.players.length > 0) {
                setPlayers(gameState.players);
            }
            if (gameState?.scores && Object.keys(gameState.scores).length > 0) {
                setScores(gameState.scores);
            }
            if (Array.isArray(gameState?.playedSongs) && gameState.playedSongs.length > 0) {
                setPlayedSongs(gameState.playedSongs);
            }
        };

        const handleRoundFinished = (data) => {
            if (data?.gameId && String(data.gameId) !== String(gameId)) return;
            if (data?.scores) setScores(data.scores);
            if (Array.isArray(data?.playedSongs)) setPlayedSongs(data.playedSongs);
        };

        const handlePlayAgainEvent = () => {
            setRestarting(false);
            setError(null);
            navigate(`/lobby/${gameId}`);
        };

        const handleError = (message) => {
            setRestarting(false);
            setError(typeof message === "string" ? message : "Could not restart the game.");
        };

        const handleVisibilityChange = () => {
            if (document.visibilityState === "visible") {
                if (!socket.connected) {
                    socket.connect();
                } else {
                    join();
                }
            }
        };

        socket.on("gameState", handleGameState);
        socket.on("roundFinished", handleRoundFinished);
        socket.on("playAgain", handlePlayAgainEvent);
        socket.on("error", handleError);
        socket.on("connect", join);
        document.addEventListener("visibilitychange", handleVisibilityChange);

        if (socket.connected) {
            join();
        }

        // Cleanup on unmount
        return () => {
            document.removeEventListener("visibilitychange", handleVisibilityChange);
            socket.off("connect", join);
            socket.off("gameState", handleGameState);
            socket.off("roundFinished", handleRoundFinished);
            socket.off("playAgain", handlePlayAgainEvent);
            socket.off("error", handleError);
        };
    }, [gameId, navigate, socket]);

    function handlePlayAgain() {
        if (restarting) return;
        setError(null);
        setRestarting(true);
        socket.emit("playAgain", {
            gameId,
            playerId: localStorage.getItem("playerId"),
        });
    }

    function handleReturnHome() {
        const playerId = localStorage.getItem("playerId");
        let navigated = false;
        const go = () => {
            if (navigated) return;
            navigated = true;
            localStorage.removeItem("gameId");
            localStorage.removeItem("playerId");
            localStorage.removeItem("isHost");
            navigate("/");
        };

        if (playerId && socket.connected) {
            socket.emit("leaveGame", { gameId, playerId }, go);
            setTimeout(go, 250);
        } else {
            go();
        }
    }

    return(
        <div className="leaderboard-container">
            <h1 className="leaderboard-title">Leaderboard</h1>
            <div className="leaderboard-list">
                {rankedPlayers.map((player, index) => (
                    <div key={player.player_id} className="leaderboard-item">
                        <div className="leaderboard-rank">{index + 1}</div>
                        <div className="leaderboard-name">{player.player_name}</div>
                        <div className="leaderboard-score">{scores[player.player_id] || 0}</div>
                    </div>
                ))}
            </div>
            {error && <p className="leaderboard-error">{error}</p>}
            <div className="leaderboard-actions">
                <button className="primary" onClick={handlePlayAgain} disabled={restarting}>
                    {restarting ? "Starting..." : "Play Again"}
                </button>
                <button className="secondary" onClick={handleReturnHome}>Return to Home</button>
            </div>
            {playedSongs.length > 0 && (
                <SongTracker
                    playedSongs={playedSongs}
                    players={players}
                    defaultOpen={true}
                    title="Songs Played"
                />
            )}
        </div>
     );
}

export default Leaderboard;
