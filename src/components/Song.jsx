import '../css/Song.css';

function Song({id, title, artist, duration_ms, image_url, isSelected = false, disabled = false, onClick}) {
    const classes = [
        "song-container",
        isSelected ? "selected" : "",
    ].filter(Boolean).join(" ");

    return(
        <div
            className={classes}
            onClick={disabled ? undefined : onClick}
            data-id={id}
            data-title={title}
            data-artist={artist}
            data-duration_ms={duration_ms}
            data-image_url={image_url}
            style={{ opacity: disabled && !isSelected ? 0.55 : 1, cursor: disabled ? "default" : "pointer" }}
        >
            <div>
                {image_url && <img src={image_url} alt={title} className="song-image" />}
            </div>
            <div>
                <h2>{title}</h2>
                <p>Artist: {artist}</p>
            </div>
        </div>
    );
}

export default Song;