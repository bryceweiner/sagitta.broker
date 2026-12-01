// One cheap burst on a confirmed commit. DOM spans, CSS-driven, gone in a second. Skipped under reduced motion.
// The flecks are copper, with the side's colour as one of three, so the burst never relies on red/green alone.
export function confetti(side: 0 | 1) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const host = document.createElement("div");
  host.className = "confetti";
  host.setAttribute("aria-hidden", "true");
  const colors = [side === 0 ? "var(--color-up)" : "var(--color-down)", "var(--color-accent)", "var(--color-accent-hi)"];
  for (let i = 0; i < 40; i++) {
    const p = document.createElement("i");
    const angle = (Math.PI * 2 * i) / 40 + Math.random() * 0.4;
    const dist = 140 + Math.random() * 200;
    p.style.setProperty("--x", `${Math.cos(angle) * dist}px`);
    p.style.setProperty("--y", `${Math.sin(angle) * dist - 110}px`);
    p.style.setProperty("--r", `${Math.random() * 720 - 360}deg`);
    p.style.setProperty("--d", `${700 + Math.random() * 500}ms`);
    p.style.background = colors[i % colors.length]!;
    p.style.width = p.style.height = `${5 + Math.random() * 7}px`;
    host.appendChild(p);
  }
  document.body.appendChild(host);
  setTimeout(() => host.remove(), 1400);
}
