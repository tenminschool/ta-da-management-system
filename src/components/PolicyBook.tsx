import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, ZoomIn, ZoomOut } from "lucide-react";
import { getToken } from "../api.js";
import { Card, Notice, Spinner } from "./ui.js";

/**
 * The Policy Book, drawn as a page-turning book. The server hands over the PDF; the pages are
 * painted to images here, so there is no PDF viewer, toolbar or download button on screen.
 * (A page image can always be screenshotted — this keeps casual saving and printing out of reach.)
 */
export default function PolicyBook() {
  const [pages, setPages] = useState<string[]>([]);
  const [ratio, setRatio] = useState(1.414);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [width, setWidth] = useState(0);
  const [boxH, setBoxH] = useState(0); // the reading area's height (used in full screen)
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const res = await fetch("/api/policy-book", { headers: { Authorization: `Bearer ${getToken()}` } });
        if (!res.ok) {
          const msg = await res.json().then((b) => b.error).catch(() => "");
          throw new Error(msg || "The Policy Book could not be opened.");
        }
        const data = new Uint8Array(await res.arrayBuffer());
        const pdfjs = await import("pdfjs-dist");
        const worker = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
        pdfjs.GlobalWorkerOptions.workerSrc = worker;
        const doc = await pdfjs.getDocument({ data }).promise;
        const out: string[] = [];
        for (let n = 1; n <= doc.numPages; n++) {
          const page = await doc.getPage(n);
          const base = page.getViewport({ scale: 1 });
          if (n === 1) setRatio(base.height / base.width);
          // Drawn wide enough to stay sharp on a large or high-density screen.
          const viewport = page.getViewport({ scale: 2000 / base.width });
          const canvas = document.createElement("canvas");
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          await page.render({ canvasContext: canvas.getContext("2d")!, viewport, canvas }).promise;
          out.push(canvas.toDataURL("image/jpeg", 0.82));
          if (dead) return;
          if (n <= 2 || n === doc.numPages) setPages([...out]);
        }
        if (!dead) setPages(out);
      } catch (e) {
        if (!dead) setError((e as Error).message);
      } finally {
        if (!dead) setLoading(false);
      }
    })();
    return () => { dead = true; };
  }, []);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => { setWidth(el.clientWidth); setBoxH(el.clientHeight); };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [pages.length > 0]);

  // Full screen: the book fills the screen. The browser's own full screen is tried first; where it
  // is refused — inside HQ's frame unless HQ allows it, or on an iPhone — the book fills the whole
  // window (or the whole HQ panel) instead, so the button always does something.
  const [full, setFull] = useState(false);
  const [native, setNative] = useState(false);
  useEffect(() => {
    const on = () => {
      if (document.fullscreenElement) return;
      // Left the browser's full screen (Esc or the browser's own control).
      setNative(false);
      setFull(false);
    };
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, []);
  useEffect(() => {
    if (!full || native) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setFull(false); };
    window.addEventListener("keydown", esc);
    // The page underneath must not scroll while the book covers it.
    const before = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", esc); document.body.style.overflow = before; };
  }, [full, native]);
  const toggleFull = async () => {
    if (full) {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      setNative(false);
      setFull(false);
      return;
    }
    if (document.fullscreenEnabled && shell.current?.requestFullscreen) {
      try {
        await shell.current.requestFullscreen();
        setNative(true);
        setFull(true);
        return;
      } catch {
        /* refused: fall back to filling the window */
      }
    }
    setNative(false);
    setFull(true);
  };
  const shell = useRef<HTMLDivElement>(null);
  const [vh, setVh] = useState(typeof window !== "undefined" ? window.innerHeight : 800);
  useEffect(() => {
    const on = () => setVh(window.innerHeight);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);

  // A narrow screen reads one page at a time; a wide one gets the two-page book.
  const single = width > 0 && width < 700;

  // The two-page book. Faces 0–1 are the front cover and its inside; PDF page n is face n + 1. It
  // ends on the inside of the back cover and the back cover itself, so the closed book shows a back.
  const faces: string[] = ["cover", "inside", ...pages];
  if (faces.length % 2 === 1) faces.push("blank");
  faces.push("endpaper", "back");
  const leaves = faces.length / 2;

  // One page at a time: front cover, every PDF page, back cover.
  const sheets = ["cover", ...pages, "back"];

  const [flipped, setFlipped] = useState(0); // two-page book: leaves turned
  const [index, setIndex] = useState(0); // one page at a time: the sheet shown
  // Zoom, on any screen: the pages grow and the reader scrolls around them; the arrows still turn pages.
  const ZOOMS = [1, 1.25, 1.5, 2, 2.5];
  const [zoomAt, setZoomAt] = useState(0);
  const zoom = ZOOMS[zoomAt];
  // A leaf being turned: held by the reader (`drag`, following the pointer) or finishing its turn on
  // its own (`moving`). Either way it stays on top of every other page until it lands.
  const TURN_MS = 1000;
  const [drag, setDrag] = useState<{ leaf: number; angle: number } | null>(null);
  const held = useRef<{ leaf: number; startX: number; startAngle: number; angle: number; moved: boolean } | null>(null);
  const [moving, setMoving] = useState<number | null>(null);
  const movingTimer = useRef<number | undefined>(undefined);
  const turning = (leaf: number) => {
    setMoving(leaf);
    window.clearTimeout(movingTimer.current);
    movingTimer.current = window.setTimeout(() => setMoving(null), TURN_MS);
  };
  useEffect(() => () => window.clearTimeout(movingTimer.current), []);

  const go = (d: number) => {
    if (single) {
      setIndex((i) => Math.max(0, Math.min(sheets.length - 1, i + d)));
      return;
    }
    const next = Math.max(0, Math.min(leaves, flipped + d));
    if (next === flipped) return;
    turning(d > 0 ? flipped : flipped - 1);
    setFlipped(next);
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") go(1);
      if (e.key === "ArrowLeft") go(-1);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [leaves, single, sheets.length, flipped]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sizes. In full screen the book fits the screen's height; otherwise it fills the width.
  // In full screen the book fills the space left after the controls — as big as it can be while the
  // whole page stays visible. Elsewhere it fills the width, up to a comfortable reading size.
  const fitH = full ? Math.max(0, boxH - 24) / ratio : Infinity;
  const pageW = zoom * (single
    ? Math.max(160, Math.min(width, fitH))
    : Math.max(160, Math.min(full ? Infinity : 760, width / 2 - (full ? 8 : 24), fitH)));
  const pageH = pageW * ratio;
  // Closed, the front cover sits centred; once every leaf is turned the back cover does.
  const shift = flipped === 0 ? -pageW / 2 : flipped === leaves ? pageW / 2 : 0;

  const pageLabel = (face: string) => {
    const n = faces.indexOf(face);
    return n >= 2 && n - 1 <= pages.length ? n - 1 : 0;
  };
  let label: string;
  if (single) {
    label = index === 0 ? "Front cover" : index === sheets.length - 1 ? "Back cover" : `Page ${index} of ${pages.length}`;
  } else if (flipped === 0) {
    label = "Front cover";
  } else if (flipped === leaves) {
    label = "Back cover";
  } else {
    const shown = [faces[flipped * 2 - 1], faces[flipped * 2]].map(pageLabel).filter(Boolean);
    label = !shown.length
      ? "Inside cover"
      : `${shown.length > 1 ? `Pages ${shown[0]}–${shown[1]}` : `Page ${shown[0]}`} of ${pages.length}`;
  }
  const atStart = single ? index === 0 : flipped === 0;
  const atEnd = single ? index === sheets.length - 1 : flipped === leaves;

  return (
    <div className="space-y-4">
      <Card
        title="Policy Book"
        subtitle="Turn the pages with the arrows, the arrow keys, or by tapping a page. For reading only."
        actions={pages.length > 0 ? (
          <button className="btn-ghost !px-3 !py-1.5 text-xs" onClick={() => void toggleFull()}>
            <Maximize2 size={14} /> Full screen
          </button>
        ) : undefined}
      >
        {error && <Notice tone="error" items={[error]} />}
        {loading && pages.length === 0 && <Spinner />}
        {pages.length > 0 && (
          <div
            ref={shell}
            className={`select-none print:hidden ${!full ? "-mx-2 sm:mx-0" : `flex flex-col bg-slate-900 px-3 pb-2 pt-12 ${native ? "relative h-full w-full" : "fixed inset-0 z-[100]"}`}`}
            onContextMenu={(e) => e.preventDefault()}
          >
            {full && (
              <button
                className="absolute right-4 top-4 z-10 flex items-center gap-1.5 rounded-lg bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/20"
                onClick={() => void toggleFull()}
              >
                <Minimize2 size={14} /> Exit full screen
              </button>
            )}
            {/* The reading area: a warm "desk" the book lies on. Zoomed in, it scrolls. */}
            <div
              ref={box}
              className={`rounded-xl ${full ? `min-h-0 flex-1 py-3 ${zoom > 1 ? "" : "flex flex-col justify-center"}` : "bg-[#efebe4] py-6"} ${zoom > 1 ? "overflow-auto" : "overflow-hidden"}`}
              style={zoom > 1 && !full ? { maxHeight: vh * 0.8 } : undefined}
            >
              {single ? (
                // One page at a time; tap the right two-thirds for the next page, the left third to go back
                // (not while zoomed, when a tap is for scrolling).
                <div className="relative mx-auto" style={{ width: pageW, height: pageH }}>
                  <div
                    key={index}
                    className="absolute inset-0 animate-[pageIn_.35s_ease-out] overflow-hidden rounded-sm"
                    style={{ boxShadow: "0 18px 40px -12px rgba(0,0,0,.45), 0 2px 6px rgba(0,0,0,.15)" }}
                    onClick={(e) => {
                      if (zoom > 1) return;
                      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      go(e.clientX - r.left < r.width / 3 ? -1 : 1);
                    }}
                  >
                    <Face src={sheets[index]} w={pageW} h={pageH} flat />
                  </div>
                </div>
              ) : (
                <div
                  className="relative mx-auto transition-transform duration-700 ease-in-out"
                  style={{ width: pageW * 2, height: pageH, perspective: 2600, transform: `translateX(${shift}px)` }}
                >
                  {/* The book block under the pages: a shadow on the desk and the stacked page edges on
                      each side — more on the left as you read on, fewer on the right. */}
                  {flipped > 0 && <PageStack side="left" w={pageW} h={pageH} depth={Math.min(6, flipped)} />}
                  {flipped < leaves && <PageStack side="right" w={pageW} h={pageH} depth={Math.min(6, leaves - flipped)} />}
                  {Array.from({ length: leaves }, (_, i) => {
                    const turned = i < flipped;
                    const base = turned ? -180 : 0;
                    const dragging = drag?.leaf === i;
                    const angle = dragging ? drag.angle : base;
                    const active = dragging || moving === i;
                    // How far up the page stands: darkest when it is upright, light again as it lands.
                    const shade: Shade = dragging ? Math.sin((Math.abs(angle) / 180) * Math.PI) * 0.32 : moving === i ? "turning" : 0;
                    const release = (cancel: boolean) => {
                      const h = held.current;
                      held.current = null;
                      if (!h) return;
                      if (!h.moved) {
                        if (!cancel) go(turned ? -1 : 1);
                        return;
                      }
                      // Past about a third of the way it carries on over; otherwise it falls back.
                      const over = h.startAngle === 0 ? h.angle < -60 : h.angle < -120;
                      setDrag(null);
                      turning(i);
                      setFlipped(over && !cancel ? i + 1 : i);
                    };
                    return (
                      <div
                        key={i}
                        className="absolute top-0 cursor-grab active:cursor-grabbing"
                        style={{
                          left: "50%", width: pageW, height: pageH, transformOrigin: "left center",
                          transformStyle: "preserve-3d", willChange: "transform", touchAction: zoom > 1 ? "auto" : "pan-y",
                          transition: dragging ? "none" : `transform ${TURN_MS}ms cubic-bezier(.3,.1,.2,1)`,
                          transform: `rotateY(${angle}deg)`,
                          zIndex: active ? 1000 : 10 + (turned ? i : leaves - i),
                        }}
                        onPointerDown={(e) => {
                          if (zoom > 1 || e.button > 0) return;
                          e.currentTarget.setPointerCapture(e.pointerId);
                          held.current = { leaf: i, startX: e.clientX, startAngle: base, angle: base, moved: false };
                        }}
                        onPointerMove={(e) => {
                          const h = held.current;
                          if (!h || h.leaf !== i) return;
                          const dx = e.clientX - h.startX;
                          if (!h.moved && Math.abs(dx) < 6) return;
                          h.moved = true;
                          // Dragging across the whole open book turns the page all the way.
                          h.angle = Math.max(-180, Math.min(0, h.startAngle + (dx / (2 * pageW)) * 180));
                          setDrag({ leaf: i, angle: h.angle });
                        }}
                        onPointerUp={() => release(false)}
                        onPointerCancel={() => release(true)}
                      >
                        <Face src={faces[i * 2]} w={pageW} h={pageH} shade={shade} lifted={active} />
                        <Face src={faces[i * 2 + 1]} w={pageW} h={pageH} back shade={shade} lifted={active} />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="mt-3 flex shrink-0 flex-wrap items-center justify-center gap-x-4 gap-y-2">
              <button className={full ? "rounded-lg p-2 text-white hover:bg-white/10 disabled:opacity-30" : "btn-ghost"} onClick={() => go(-1)} disabled={atStart} aria-label="Previous page">
                <ChevronLeft size={20} />
              </button>
              <span className={`min-w-28 text-center text-sm ${full ? "text-slate-300" : "text-slate-500"}`}>{label}</span>
              <button className={full ? "rounded-lg p-2 text-white hover:bg-white/10 disabled:opacity-30" : "btn-ghost"} onClick={() => go(1)} disabled={atEnd} aria-label="Next page">
                <ChevronRight size={20} />
              </button>
              <div className={`flex items-center gap-1 rounded-lg ${full ? "" : "ring-1 ring-slate-200"}`}>
                <button
                  className={`rounded-lg p-2 disabled:opacity-30 ${full ? "text-white hover:bg-white/10" : "text-slate-600 hover:bg-slate-100"}`}
                  onClick={() => setZoomAt((z) => Math.max(0, z - 1))}
                  disabled={zoomAt === 0}
                  aria-label="Zoom out"
                >
                  <ZoomOut size={18} />
                </button>
                <span className={`w-12 text-center text-xs font-semibold tabular-nums ${full ? "text-slate-300" : "text-slate-600"}`}>
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  className={`rounded-lg p-2 disabled:opacity-30 ${full ? "text-white hover:bg-white/10" : "text-slate-600 hover:bg-slate-100"}`}
                  onClick={() => setZoomAt((z) => Math.min(ZOOMS.length - 1, z + 1))}
                  disabled={zoomAt === ZOOMS.length - 1}
                  aria-label="Zoom in"
                >
                  <ZoomIn size={18} />
                </button>
              </div>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}

/** Shade on a turning page: a set amount while it is dragged, or the whole turn's light change. */
type Shade = number | "turning";

/** The light falling on a page as it turns: a darkening across it, strongest near the spine. */
function TurnShade({ shade, back }: { shade: Shade; back: boolean }) {
  if (!shade) return null;
  return (
    <div
      className={`pointer-events-none absolute inset-0 z-20 ${shade === "turning" ? "animate-[leafShade_1s_ease-in-out]" : ""}`}
      style={{
        background: `linear-gradient(${back ? 270 : 90}deg, rgba(0,0,0,.55) 0%, rgba(0,0,0,.25) 45%, rgba(0,0,0,.12) 100%)`,
        opacity: shade === "turning" ? 0 : shade,
      }}
    />
  );
}

function Face({ src, w, h, back = false, flat = false, shade = 0, lifted = false }: { src?: string; w: number; h: number; back?: boolean; flat?: boolean; shade?: Shade; lifted?: boolean }) {
  if (src === "cover") return <><Cover w={w} h={h} flat={flat} /><TurnShadeLayer shade={shade} back={back} w={w} h={h} /></>;
  if (src === "back") return <><BackCover w={w} h={h} turned={back} flat={flat} /><TurnShadeLayer shade={shade} back={back} w={w} h={h} /></>;
  return (
    <div
      className="absolute inset-0 overflow-hidden bg-white"
      style={{
        width: w, height: h, backfaceVisibility: "hidden",
        transform: back ? "rotateY(180deg)" : undefined,
        // A lifted page throws a soft shadow onto the one beneath it.
        boxShadow: lifted ? "0 10px 30px -6px rgba(0,0,0,.35)" : undefined,
        transition: "box-shadow .3s",
      }}
    >
      <TurnShade shade={shade} back={back} />
      {/* The page curving into the spine: darker at the fold, fading out across the page. */}
      {!flat && (
        <div
          className="pointer-events-none absolute inset-0 z-10"
          style={{
            background: `linear-gradient(${back ? 270 : 90}deg, rgba(0,0,0,.28) 0%, rgba(0,0,0,.10) 2.5%, rgba(0,0,0,.03) 7%, transparent 14%, transparent 94%, rgba(0,0,0,.04) 100%)`,
          }}
        />
      )}
      {src === "inside" || src === "endpaper" ? (
        // The inside of a cover: plain paper.
        <div className="flex h-full w-full items-end justify-center bg-[#f7f5f0] p-[8%]">
          <p className="text-center text-slate-400" style={{ fontSize: Math.max(9, w / 40) }}>
            For reading only · 10 Minute School
          </p>
        </div>
      ) : src === "blank" ? (
        <div className="h-full w-full bg-white" />
      ) : (
        src && <img src={src} alt="" draggable={false} className="pointer-events-none h-full w-full object-fill" />
      )}
    </div>
  );
}

/** Shade over a cover while it turns: its own face-sized layer, as the cover draws itself. */
function TurnShadeLayer({ shade, back, w, h }: { shade: Shade; back: boolean; w: number; h: number }) {
  if (!shade) return null;
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" style={{ width: w, height: h, backfaceVisibility: "hidden", transform: back ? "rotateY(180deg)" : undefined }}>
      <TurnShade shade={shade} back={back} />
    </div>
  );
}

const COVER_BG = "linear-gradient(135deg, #1c1917 0%, #292524 55%, #0c0a09 100%)";

/**
 * The back cover, laid out like the front: logo at the top, "Thank You" in the middle, and who to
 * ask about the policy, seen when the book is closed at the end.
 */
function BackCover({ w, h, turned, flat }: { w: number; h: number; turned: boolean; flat: boolean }) {
  const u = w / 100; // sizes scale with the page
  return (
    <div
      className={`absolute inset-0 flex flex-col items-center justify-between overflow-hidden text-white ${flat ? "rounded-md" : "rounded-l-md"}`}
      style={{
        width: w, height: h, backfaceVisibility: "hidden", padding: `${12 * u}px ${9 * u}px`,
        transform: turned ? "rotateY(180deg)" : undefined,
        background: COVER_BG,
        boxShadow: flat ? undefined : "inset -6px 0 10px -4px rgba(0,0,0,.6), inset 1px 0 0 rgba(255,255,255,.06)",
      }}
    >
      {/* Spine edge, on the right once the book is closed face down */}
      {!flat && <div className="absolute inset-y-0 right-0" style={{ width: 3 * u, background: "linear-gradient(270deg, rgba(0,0,0,.5), transparent)" }} />}
      <img src="/logo.png" alt="" draggable={false} className="pointer-events-none rounded-xl" style={{ width: 18 * u, height: 18 * u }} />
      <div className="text-center">
        <div className="mx-auto mb-[6%] h-px bg-amber-300/60" style={{ width: 30 * u }} />
        <h2 className="font-bold tracking-tight" style={{ fontSize: 13 * u, lineHeight: 1.05 }}>Thank You</h2>
        <p className="mt-[4%] uppercase text-amber-200/80" style={{ fontSize: 3.6 * u, letterSpacing: "0.3em" }}>The End</p>
        <div className="mx-auto mt-[6%] h-px bg-amber-300/60" style={{ width: 30 * u }} />
        <p className="mx-auto mt-[8%] text-stone-300" style={{ fontSize: 4 * u, lineHeight: 1.45, maxWidth: 70 * u }}>
          If you have any query, please reach out to the
          <br />
          <span className="font-semibold text-white">HR &amp; Admin Department</span>.
        </p>
      </div>
      <p className="uppercase text-stone-400" style={{ fontSize: 3.2 * u, letterSpacing: "0.25em" }}>10 Minute School</p>
    </div>
  );
}

/** The front cover, drawn rather than taken from the PDF, so the book always opens on a title. */
function Cover({ w, h, flat = false }: { w: number; h: number; flat?: boolean }) {
  const u = w / 100; // sizes scale with the page
  return (
    <div
      className={`absolute inset-0 flex flex-col items-center justify-between overflow-hidden text-white ${flat ? "rounded-md" : "rounded-r-md"}`}
      style={{
        width: w, height: h, backfaceVisibility: "hidden", padding: `${12 * u}px ${9 * u}px`,
        background: COVER_BG,
        boxShadow: flat ? undefined : "inset 6px 0 10px -4px rgba(0,0,0,.6), inset -1px 0 0 rgba(255,255,255,.06)",
      }}
    >
      {/* Spine edge */}
      {!flat && <div className="absolute inset-y-0 left-0" style={{ width: 3 * u, background: "linear-gradient(90deg, rgba(0,0,0,.5), transparent)" }} />}
      <img src="/logo.png" alt="" draggable={false} className="pointer-events-none rounded-xl" style={{ width: 18 * u, height: 18 * u }} />
      <div className="text-center">
        <div className="mx-auto mb-[6%] h-px bg-amber-300/60" style={{ width: 30 * u }} />
        <h2 className="font-bold tracking-tight" style={{ fontSize: 13 * u, lineHeight: 1.05 }}>Policy Book</h2>
        <p className="mt-[5%] text-stone-300" style={{ fontSize: 4.4 * u, lineHeight: 1.35 }}>
          Transportation Allowance
          <br />& Per-Diem
        </p>
        <div className="mx-auto mt-[6%] h-px bg-amber-300/60" style={{ width: 30 * u }} />
      </div>
      <p className="uppercase text-stone-400" style={{ fontSize: 3.2 * u, letterSpacing: "0.25em" }}>10 Minute School</p>
    </div>
  );
}

/**
 * The pages stacked under the open book on one side: thin offset edges that read as paper, and the
 * book's shadow on the desk. `depth` is how many edges show (more pages → thicker).
 */
function PageStack({ side, w, h, depth }: { side: "left" | "right"; w: number; h: number; depth: number }) {
  const dir = side === "left" ? -1 : 1;
  const edges = Array.from({ length: depth }, (_, i) => {
    const x = dir * (i + 1) * 1.5;
    const y = (i + 1) * 1.2;
    return `${x}px ${y}px 0 -0.5px #fbfaf7, ${x}px ${y}px 0 0 #d8d2c8`;
  });
  return (
    <div
      className="absolute top-0"
      style={{
        left: side === "left" ? 0 : "50%", width: w, height: h, background: "#fbfaf7",
        borderRadius: side === "left" ? "3px 0 0 3px" : "0 3px 3px 0",
        boxShadow: [...edges, `${dir * 10}px 22px 40px -14px rgba(0,0,0,.45)`].join(", "),
      }}
    />
  );
}
