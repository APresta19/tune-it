import { useState } from "react";
import { ChevronDown, ChevronUp, Music } from "lucide-react";
import "../css/SongTracker.css";

function SongTracker({
    playedSongs = [],
    players = [],
    defaultOpen = false,
    title = "Played Songs",
}) {
    const [isOpen, setIsOpen] = useState(defaultOpen);

    function getAddedByName(song) {
        if (song.added_by_name) return song.added_by_name;
        const match = players.find((p) => p.player_id === song.added_by_id);
        return match?.player_name || "Unknown";
    }

    const displaySongs = [...playedSongs].reverse();

    return (
        <div className="song-tracker">
            <button
                type="button"
                className="song-tracker-toggle"
                onClick={() => setIsOpen((prev) => !prev)}
                aria-expanded={isOpen}
            >
                <span className="song-tracker-heading">
                    <Music size={16} aria-hidden="true" />
                    <span>{title}</span>
                    <span className="song-tracker-count">{playedSongs.length}</span>
                </span>
                {isOpen ? (
                    <ChevronUp size={18} aria-hidden="true" />
                ) : (
                    <ChevronDown size={18} aria-hidden="true" />
                )}
            </button>

            {isOpen && (
                <div className="song-tracker-list">
                    {displaySongs.length === 0 ? (
                        <p className="song-tracker-empty">
                            No songs revealed yet. Finish this round to start tracking!
                        </p>
                    ) : (
                        displaySongs.map((song, idx) => {
                            const roundNumber =
                                song.round_number ??
                                (typeof song.song_index === "number"
                                    ? song.song_index + 1
                                    : playedSongs.length - idx);
                            return (
                                <div
                                    key={song.song_id || `${song.track_uri}-${roundNumber}`}
                                    className="song-tracker-item"
                                >
                                    <span className="song-tracker-round">#{roundNumber}</span>
                                    {song.image_url ? (
                                        <img
                                            src={song.image_url}
                                            alt={`${song.track_name} cover art`}
                                            className="song-tracker-art"
                                        />
                                    ) : (
                                        <div className="song-tracker-art song-tracker-art-fallback">
                                            <Music size={16} aria-hidden="true" />
                                        </div>
                                    )}
                                    <div className="song-tracker-meta">
                                        <span className="song-tracker-title">{song.track_name}</span>
                                        <span className="song-tracker-artist">{song.track_artist}</span>
                                    </div>
                                    <span className="song-tracker-badge">
                                        {getAddedByName(song)}
                                    </span>
                                </div>
                            );
                        })
                    )}
                </div>
            )}
        </div>
    );
}

export default SongTracker;
