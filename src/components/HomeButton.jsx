import { useNavigate } from "react-router-dom";
import { Home } from "lucide-react";
import "../css/HomeButton.css";

function HomeButton({ onClick, label = "Home", className = "" }) {
  const navigate = useNavigate();

  function handleClick() {
    if (onClick) {
      onClick();
    } else {
      navigate("/");
    }
  }

  return (
    <button
      type="button"
      className={`home-button ${className}`.trim()}
      onClick={handleClick}
      aria-label={label}
    >
      <Home size={16} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}

export default HomeButton;
