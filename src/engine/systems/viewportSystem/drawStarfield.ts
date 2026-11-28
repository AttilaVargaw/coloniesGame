
import { TWO_PI } from "@/engine/lib/cameraConstants";
import Camera from "@/lib/camera";
import { mulberry32 } from "./mulberry32";

interface Star {
    x: number;
    y: number;
    z: number;
    r: number;
    opacity: number;
    color: string;
    twinklePhase: number;
    twinkleSpeed: number;
    twinkleAmount: number;
}

const rng = mulberry32(42);

const STAR_COLORS = [
    "#ffffff",
    "#fff8e7",
    "#e7f0ff",
    "#ffd2a1",
    "#a1c2ff",
    "#ffb4a2",
] as const;

const createStarfield = (count: number): Star[] => {
    return Array.from({ length: count }, () => {
        // Spherical distribution with varied depth populations.
        const layer = rng();

        const minRadius =
            layer < 0.15 ? 20000 :
                layer < 0.65 ? 60000 : 120000;

        const maxRadius =
            layer < 0.15 ? 70000 :
                layer < 0.65 ? 160000 : 250000;

        const theta = rng() * TWO_PI;
        const phi = Math.acos(2 * rng() - 1);

        // Uniform volume distribution within each radial layer.
        const r = Math.cbrt(
            minRadius ** 3 +
            rng() * (maxRadius ** 3 - minRadius ** 3)
        );

        // Most stars are faint, a few are exceptionally bright.
        const brightness = Math.pow(rng(), 2.2);

        return {
            x: r * Math.sin(phi) * Math.cos(theta),
            y: r * Math.sin(phi) * Math.sin(theta),
            z: r * Math.cos(phi),

            r: 0.5 + brightness * 1.2,
            opacity: 0.12 + brightness * 0.88,

            color: STAR_COLORS[
                Math.floor(rng() * STAR_COLORS.length)
            ],

            twinklePhase: rng() * TWO_PI,
            twinkleSpeed: 0.3 + rng() * 1.2,
            twinkleAmount: rng() * 0.16,
        };
    });
};

const starfield = createStarfield(1500);

// Cached glow sprites avoid creating radial gradients every frame.
const glowCache = new Map<string, HTMLCanvasElement>();

function getGlowSprite(color: string): HTMLCanvasElement {
    const cached = glowCache.get(color);
    if(cached) return cached;

    const size = 96;
    const canvas = document.createElement("canvas");

    canvas.width = size;
    canvas.height = size;

    const ctx = canvas.getContext("2d")!;
    const center = size / 2;

    const gradient = ctx.createRadialGradient(
        center, center, 0,
        center, center, center
    );

    gradient.addColorStop(0, color);
    gradient.addColorStop(0.12, color);
    gradient.addColorStop(0.4, "rgba(255,255,255,0.12)");
    gradient.addColorStop(1, "rgba(0,0,0,0)");

    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);

    glowCache.set(color, canvas);
    return canvas;
}

interface ProjectedStar {
    x: number;
    y: number;
    r: number;
    alpha: number;
    color: string;
    glow: boolean;
    spikes: boolean;
}


function drawDiffraction(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    radius: number,
    color: string,
    alpha: number
) {
    const length = radius * 7;

    ctx.save();
    ctx.globalCompositeOperation = "screen";

    // Soft horizontal and vertical glow.
    for(const [angle, scale] of [
        [0, 1],
        [Math.PI / 2, 0.72],
    ]) {
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(angle);

        const gradient = ctx.createLinearGradient(
            -length, 0, length, 0
        );

        gradient.addColorStop(0, "transparent");
        gradient.addColorStop(0.35, `${color}00`);
        gradient.addColorStop(0.5, color);
        gradient.addColorStop(0.65, `${color}00`);
        gradient.addColorStop(1, "transparent");

        ctx.globalAlpha = alpha * 0.55;

        ctx.fillStyle = gradient;
        ctx.beginPath();

        ctx.moveTo(-length, 0);
        ctx.quadraticCurveTo(-length * 0.45, radius * scale * 0.12, 0, radius * scale * 0.35);
        ctx.quadraticCurveTo(length * 0.45, radius * scale * 0.12, length, 0);
        ctx.quadraticCurveTo(length * 0.45, -radius * scale * 0.12, 0, -radius * scale * 0.35);
        ctx.quadraticCurveTo(-length * 0.45, -radius * scale * 0.12, -length, 0);

        ctx.closePath();
        ctx.fill();

        ctx.restore();
    }

    // Thin, bright diffraction rays.
    ctx.globalAlpha = alpha * 0.65;

    for(const [angle, scale] of [
        [0, 1],
        [Math.PI / 2, 0.72],
    ]) {
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(angle);

        const len = length * scale;

        const gradient = ctx.createLinearGradient(
            -len, 0, len, 0
        );

        gradient.addColorStop(0, "transparent");
        gradient.addColorStop(0.5, color);
        gradient.addColorStop(1, "transparent");

        ctx.strokeStyle = gradient;
        ctx.lineWidth = Math.max(0.4, radius * 0.12);

        ctx.beginPath();
        ctx.moveTo(-len, 0);
        ctx.lineTo(len, 0);
        ctx.stroke();

        ctx.restore();
    }

    // Bright central highlight.
    ctx.globalAlpha = alpha;

    const core = ctx.createRadialGradient(
        x, y, 0,
        x, y, radius * 2.2
    );

    core.addColorStop(0, "#ffffff");
    core.addColorStop(0.25, color);
    core.addColorStop(1, "transparent");

    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(x, y, radius * 2.2, 0, TWO_PI);
    ctx.fill();

    ctx.restore();
}

export function drawStarfield(
    ctx: CanvasRenderingContext2D,
    camera: Camera,
    timeSeconds: number
) {
    ctx.save();

    const cores: ProjectedStar[] = [];
    const glows: ProjectedStar[] = [];

    for(const s of starfield) {
        const projected = camera.project([s.x, s.y, s.z]);

        if(!projected) continue;

        // Fade stars as they become too distant.
        const depthFade = Math.min(
            1,
            Math.max(0, projected.scale * 80)
        );

        // Subtle independent twinkling.
        const twinkle =
            1 - s.twinkleAmount * (
                0.5 + 0.5 * Math.sin(
                    timeSeconds * s.twinkleSpeed +
                    s.twinklePhase
                )
            );

        const alpha = s.opacity * depthFade * twinkle;

        const radius = Math.max(
            0.4,
            Math.min(3, s.r * projected.scale * 200)
        );

        if(alpha < 0.04) continue;

        const star: ProjectedStar = {
            x: projected.x,
            y: projected.y,
            r: radius,
            alpha,
            color: s.color,
            glow: alpha > 0.65 && radius > 1.5,
            spikes: alpha > 0.78 && radius > 2.0,
        };

        if(star.glow) {
            glows.push(star);
        }

        cores.push(star);
    }

    // Draw diffuse glow first.
    ctx.globalCompositeOperation = "screen";

    for(const star of glows) {
        const sprite = getGlowSprite(star.color);
        const size = star.r * 5;

        ctx.globalAlpha = star.alpha * 0.35;

        ctx.drawImage(
            sprite,
            star.x - size / 2,
            star.y - size / 2,
            size,
            size
        );
    }

    // Draw sharp star cores.
    ctx.globalCompositeOperation = "source-over";

    for(const star of cores) {
        ctx.globalAlpha = star.alpha;
        ctx.fillStyle = star.color;

        if(star.spikes) {
            drawDiffraction(
                ctx,
                star.x,
                star.y,
                star.r,
                star.color,
                star.alpha
            );
        }

        ctx.beginPath();
        ctx.arc(star.x, star.y, star.r, 0, TWO_PI);
        ctx.fill();
    }

    ctx.restore();
}
