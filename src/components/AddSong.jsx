import "../css/AddSong.css";
import { useState, useEffect, useRef } from "react";
import { useParams } from "react-router-dom";
import { getSocket } from "../../backend/services/socket.js";
import { useNavigate } from "react-router-dom";
import Song from "./Song";
import HomeButton from "./HomeButton";
import { prompts, getRandomPrompts } from "../data/promptConfig.js";

function AddSong() {
  const navigate = useNavigate();
  const [searchValue, setSearchValue] = useState("");
  const [songs, setSongs] = useState([]);
  const [selectedSongs, setSelectedSongs] = useState([]);
  const [isSearching, setIsSearching] = useState(false);
  const [error, setError] = useState(null);
  const [songAmountToAdd, setSongAmountToAdd] = useState(3);
  const [roomCode, setRoomCode] = useState("");
  const [players, setPlayers] = useState([]);
  const [submittedSongs, setSubmittedSongs] = useState([]);
  const [hasSubmitted, setHasSubmitted] = useState(false);

  const searchTimeoutRef = useRef(null);
  const searchRequestIdRef = useRef(0);

  const API_URL = import.meta.env.VITE_API_URL;
  const playerId = localStorage.getItem("playerId");
  const playerName = localStorage.getItem("playerName");
  const { gameId } = useParams();
  const socket = getSocket();

  function applyGameState(state) {
    if (!state) return;
    if (state.songAmountToAdd) {
      setSongAmountToAdd(Number(state.songAmountToAdd));
    }
    if (state.game?.room_code) {
      setRoomCode(state.game.room_code);
    }
    if (Array.isArray(state.players)) {
      setPlayers(state.players);
    }
    if (Array.isArray(state.songs)) {
      setSubmittedSongs(state.songs);
      const needed = Number(state.songAmountToAdd || songAmountToAdd);
      const myCount = state.songs.filter((s) => s.player_id === playerId).length;
      if (needed > 0 && myCount >= needed) {
        setHasSubmitted(true);
        setError("Waiting for other players to add songs...");
      }
    }
    if (state.phase === "playing") {
      navigate(`/playback/${gameId}`);
    }
  }

  useEffect(() => {
    fetch(`${API_URL}/game/${gameId}/state`)
      .then((res) => res.json())
      .then((state) => {
        applyGameState(state);
      })
      .catch((err) => {
        console.error("Failed to fetch game state:", err);
        setError("Failed to fetch game state. Please try again.");
      });
  }, [gameId]);

  useEffect(() => {
    const join = () => {
      if (playerId) {
        socket.emit("joinGame", { gameId, playerId, playerName });
      }
    };

    const handleState = (state) => {
      if (state?.game?.game_id && String(state.game.game_id) !== String(gameId)) return;
      applyGameState(state);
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

    socket.on("gameState", handleState);
    socket.on("connect", join);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    if (socket.connected) {
      join();
    }

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      socket.off("connect", join);
      socket.off("gameState", handleState);
      if (searchTimeoutRef.current) {
        clearTimeout(searchTimeoutRef.current);
      }
    };
  }, [gameId]);

  const handleSearchChange = (e) => {
    const value = e.target.value;
    setSearchValue(value);

    if (searchTimeoutRef.current) {
      clearTimeout(searchTimeoutRef.current);
    }

    if (value.trim() === "") {
      searchRequestIdRef.current += 1;
      setIsSearching(false);
      setSongs([]);
      return;
    }

    setIsSearching(true);
    searchTimeoutRef.current = setTimeout(() => {
      fetchSongs(value.trim());
    }, 300);
  };

  async function fetchSongs(query) {
    if (!query) return;
    const requestId = searchRequestIdRef.current + 1;
    searchRequestIdRef.current = requestId;

    try {
      const response = await fetch(
        `${API_URL}/spotify/search?q=${encodeURIComponent(query)}&gameId=${gameId}`,
      );
      const data = await response.json();

      // Ignore stale responses if the user kept typing
      if (requestId !== searchRequestIdRef.current) return;

      if (!data || !data.tracks) {
        console.error("Invalid response from Spotify API");
        setIsSearching(false);
        return;
      }

      const songList = data.tracks.items.map((item) => ({
        id: item.id,
        title: item.name,
        artist: item.artists.map((artist) => artist.name).join(", "),
        duration_ms: item.duration_ms,
        image_url: item.album.images.length > 0 ? item.album.images[0].url : null,
      }));

      setSongs(songList);
    } catch (err) {
      console.error("Spotify search failed:", err);
    } finally {
      if (requestId === searchRequestIdRef.current) {
        setIsSearching(false);
      }
    }
  }

  function handleSongClick(event) {
    if (hasSubmitted) return;
    const songElement = event.currentTarget;

    // Get the title and artist (can also use querySelector)
    const title = songElement.dataset.title;
    const artist = songElement.dataset.artist;
    const id = songElement.dataset.id;
    const duration_ms = songElement.dataset.duration_ms;
    const image_url = songElement.dataset.image_url;
    const newSong = { id, title, artist, duration_ms, image_url };

    // Prevent duplicate picks and cap at songAmountToAdd
    if (selectedSongs.some((song) => song.id === id)) {
      return;
    }
    if (selectedSongs.length >= songAmountToAdd) {
      setError(`You can only select ${songAmountToAdd} songs. Remove one to swap it.`);
      return;
    }

    setError(null);
    setSelectedSongs([...selectedSongs, newSong]);
  }
  function handleSongRemove(event) {
    if (hasSubmitted) return;
    const buttonElement = event.currentTarget;
    const songElement = buttonElement.closest(".added-song");
    const id = songElement.dataset.id;

    const updatedSongs = selectedSongs.filter((song) => song.id !== id);
    setSelectedSongs(updatedSongs);
    setError(null);
  }

  async function handleDone() {
    if (hasSubmitted) return;
    if (selectedSongs.length != songAmountToAdd) {
      setError(`Please select exactly ${songAmountToAdd} songs before proceeding.`);
      return;
    }

    console.log("Final selected songs: ", selectedSongs);

    // Backend call
    const response = await fetch(`${API_URL}/game/${gameId}/add-songs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        playerId,
        tracks: selectedSongs.map((song) => ({
          uri: `spotify:track:${song.id}`,
          title: song.title,
          artist: song.artist,
          duration_ms: song.duration_ms,
          image_url: song.image_url,
        })),
      }),
    });

    if (!response.ok) {
      const errorData = await response.text();
      alert(
        errorData.message ||
          "Failed to add songs. If you deleted the playlist, create a new game.",
      );
      return;
    }

    const data = await response.text();
    console.log("Songs added successfully:", data);

    setHasSubmitted(true);
    setError("Waiting for other players to add songs...");

    socket.emit("submitSongs", {
      gameId: gameId,
      playerId,
    });
  }

  function handleGoHome() {
    const confirmed = window.confirm("Leave this game and return home?");
    if (!confirmed) return;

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

  return (
    <div className="add-container">
      <div className="page-top-bar">
        <HomeButton onClick={handleGoHome} />
      </div>
      {roomCode && (
        <p className="room-code-pill">Room Code: <strong>{roomCode}</strong></p>
      )}
      <h1>Add {songAmountToAdd} Songs</h1>
      <input
        id="add-search"
        type="text"
        placeholder="Song Title"
        value={searchValue}
        onChange={handleSearchChange}
        disabled={hasSubmitted}
      />

      {isSearching && (
        <p className="search-status">Searching Spotify...</p>
      )}

      {songs.length > 0 && !hasSubmitted && (
        <div className="songs-list">
          {songs.map((song) => {
            const isSelected = selectedSongs.some((s) => s.id === song.id);
            const atLimit = selectedSongs.length >= songAmountToAdd;
            return (
              <Song
                key={song.id}
                onClick={handleSongClick}
                id={song.id}
                title={song.title}
                artist={song.artist}
                duration_ms={song.duration_ms}
                image_url={song.image_url}
                isSelected={isSelected}
                disabled={isSelected || atLimit}
              />
            );
          })}
        </div>
      )}
      <hr></hr>
      <div className="added-songs">
        <h2>Added Songs ({selectedSongs.length}/{songAmountToAdd})</h2>
        {selectedSongs.map((songDiv, index) => (
          <div key={songDiv.id || index} className="added-song" data-id={songDiv.id}>
            <div id="added-song-left">
              <h4>{songDiv.title}</h4>
              <p>{songDiv.artist}</p>
            </div>
            <div id="added-song-right">
              {!hasSubmitted && (
                <button className="secondary" onClick={handleSongRemove}>Remove</button>
              )}
            </div>
          </div>
        ))}
      </div>

      {players.length > 0 && (
        <div className="submission-status">
          <h3>Player Status</h3>
          <div className="submission-status-list">
            {players.map((p) => {
              const count = submittedSongs.filter((s) => s.player_id === p.player_id).length;
              const isReady = count >= songAmountToAdd;
              return (
                <div key={p.player_id} className={`submission-status-row ${isReady ? "ready" : ""}`}>
                  <span className="submission-status-name">
                    {p.player_name}{p.player_id === playerId ? " (You)" : ""}
                  </span>
                  <span className="submission-status-badge">
                    {isReady ? "Ready" : "Picking..."}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {error && <p className="error-message">{error}</p>}
      <button
        style={{ fontSize: "16px", padding: "10px 50px" }}
        onClick={handleDone}
        className="primary"
        disabled={hasSubmitted}
      >
        {hasSubmitted ? "Submitted" : "Done"}
      </button>
    </div>
  );
}

export default AddSong;
