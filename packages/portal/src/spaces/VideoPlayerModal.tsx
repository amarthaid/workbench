import { useEffect, useState } from "react";
import { Modal } from "../components/ui/Modal";
import { Button } from "../components/ui/Button";
import "./video-player.css";

export interface PlayerVideo {
  url: string;
  provider: string;
  host: string;
}

/**
 * The portal's own player for a video a Space asked to show. It lives outside
 * the Space's sandbox. The third-party frame is only created once the viewer
 * presses Play, so opening this makes no request to the host.
 */
export function VideoPlayerModal({ video, onClose }: { video: PlayerVideo | null; onClose: () => void }) {
  const [playing, setPlaying] = useState(false);
  // A newer request replaces whatever is open, back to the facade.
  useEffect(() => setPlaying(false), [video]);

  if (!video) return null;
  return (
    <Modal
      open
      onClose={onClose}
      title="Video"
      size="lg"
      className="video-player"
      // Close is in the header.
      footer={!playing ? <Button onClick={() => setPlaying(true)}>Play</Button> : undefined}
    >
      {playing ? (
        <iframe
          className="video-player-frame"
          src={video.url}
          title={`Video from ${video.host}`}
          // Safe here, unlike inside a Space: the frame is a third-party origin, never ours.
          sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox allow-forms"
          allow="fullscreen; autoplay; encrypted-media; picture-in-picture"
          referrerPolicy="strict-origin-when-cross-origin"
          allowFullScreen
          loading="eager"
        />
      ) : (
        <div className="video-player-facade">
          <span className="video-player-host">{video.host}</span>
          <p>This plays from {video.host}. The host can see your IP address.</p>
        </div>
      )}
    </Modal>
  );
}
