import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { VideoPlayerModal } from "./VideoPlayerModal";

const YT = { url: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ", provider: "youtube", host: "www.youtube-nocookie.com" };
const VIMEO = { url: "https://player.vimeo.com/video/76979871", provider: "vimeo", host: "player.vimeo.com" };

describe("VideoPlayerModal", () => {
  it("renders nothing without a video", () => {
    render(<VideoPlayerModal video={null} onClose={() => {}} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows a facade first and creates no iframe until Play", () => {
    const { baseElement } = render(<VideoPlayerModal video={YT} onClose={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Video" })).toBeInTheDocument();
    expect(screen.getByText("www.youtube-nocookie.com")).toBeInTheDocument();
    expect(screen.getByText("This plays from www.youtube-nocookie.com. The host can see your IP address.")).toBeInTheDocument();
    expect(baseElement.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("Play creates the iframe with the exact attributes", () => {
    const { baseElement } = render(<VideoPlayerModal video={YT} onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    const f = baseElement.querySelector("iframe") as HTMLIFrameElement;
    expect(f).not.toBeNull();
    expect(f.getAttribute("src")).toBe(YT.url);
    expect(f.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox allow-forms");
    expect(f.getAttribute("allow")).toBe("fullscreen; autoplay; encrypted-media; picture-in-picture");
    expect(f.getAttribute("referrerpolicy")).toBe("strict-origin-when-cross-origin");
    expect(f.getAttribute("loading")).toBe("eager");
    expect(f.hasAttribute("allowfullscreen")).toBe(true);
    expect(f.getAttribute("title")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Play" })).not.toBeInTheDocument();
  });

  it("Close and Escape ask to close", () => {
    const onClose = vi.fn();
    render(<VideoPlayerModal video={YT} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("removes the iframe when the video is cleared", () => {
    const { baseElement, rerender } = render(<VideoPlayerModal video={YT} onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    rerender(<VideoPlayerModal video={null} onClose={() => {}} />);
    expect(baseElement.querySelector("iframe")).toBeNull();
  });

  it("a second request replaces the player and goes back to a facade", () => {
    const { baseElement, rerender } = render(<VideoPlayerModal video={YT} onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    rerender(<VideoPlayerModal video={VIMEO} onClose={() => {}} />);
    expect(baseElement.querySelector("iframe")).toBeNull();
    expect(screen.getByText(/This plays from player.vimeo.com/)).toBeInTheDocument();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });
});
