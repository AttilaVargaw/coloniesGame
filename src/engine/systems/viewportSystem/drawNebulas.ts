
import Camera from "@/lib/camera";
import { mulberry32 } from "./mulberry32";

interface NebulaCloud {
    x: number;
    y: number;
    z: number;
    radius: number;
    color: string;
    seed: number;
}

const NEBULA_PALETTE = [
    "rgba(120, 40, 180, 0.025)",
    "rgba(40, 100, 200, 0.022)",
    "rgba(200, 60, 60, 0.018)",
    "rgba(40, 180, 120, 0.018)",
    "rgba(200, 140, 40, 0.018)",
    "rgba(80, 60, 160, 0.022)",
    "rgba(40, 160, 160, 0.018)",
    "rgba(180, 40, 100, 0.018)",
] as const;

const rng = mulberry32(99);

const nebulas: NebulaCloud[] = Array.from({ length: 10 }, () => ({
    x: (rng() - 0.5) * 240000,
    y: (rng() - 0.5) * 240000,
    z: (rng() - 0.5) * 200000,
    radius: 20000 + rng() * 40000,
    color: NEBULA_PALETTE[
        Math.floor(rng() * NEBULA_PALETTE.length)
    ],
    seed: Math.floor(rng() * 2147483647),
}));

const TEXTURE_SIZE = 384;

// Textures are generated once and reused every frame.
const textureCache = new Map<number, HTMLCanvasElement>();

function createNebulaTexture(
    nebula: NebulaCloud
): HTMLCanvasElement {
    const cached = textureCache.get(nebula.seed);
    if(cached) return cached;

    const size = TEXTURE_SIZE;
    const center = size / 2;

    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;

    const ctx = canvas.getContext("2d")!;

    const random = mulberry32(nebula.seed);

    ctx.globalCompositeOperation = "screen";

    // Large, diffuse outer glow.
    const outer = ctx.createRadialGradient(
        center, center, 0,
        center, center, center
    );

    outer.addColorStop(0, nebula.color);
    outer.addColorStop(0.35, nebula.color);
    outer.addColorStop(1, "transparent");

    ctx.fillStyle = outer;
    ctx.fillRect(0, 0, size, size);

    // Organic overlapping gas formations.
    const blobCount = 7 + Math.floor(random() * 5);

    for(let i = 0; i < blobCount; i++) {
        const angle = random() * Math.PI * 2;
        const distance = random() * 100;

        const x = center + Math.cos(angle) * distance;
        const y = center + Math.sin(angle) * distance;

        const radius = 20 + random() * 75;

        const gradient = ctx.createRadialGradient(
            x, y, 0,
            x, y, radius
        );

        gradient.addColorStop(0, nebula.color);
        gradient.addColorStop(0.25, nebula.color);
        gradient.addColorStop(0.65, nebula.color);
        gradient.addColorStop(1, "transparent");

        ctx.fillStyle = gradient;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
    }

    // Wispy filaments give the clouds more structure.
    ctx.lineCap = "round";

    for(let i = 0; i < 10; i++) {
        const angle = random() * Math.PI * 2;
        const length = 30 + random() * 115;

        const x = center + Math.cos(angle) * (random() * 65);
        const y = center + Math.sin(angle) * (random() * 65);

        const endX = x + Math.cos(angle) * length;
        const endY = y + Math.sin(angle) * length;

        const controlX =
            (x + endX) / 2 + (random() - 0.5) * 55;
        const controlY =
            (y + endY) / 2 + (random() - 0.5) * 55;

        ctx.strokeStyle = nebula.color;
        ctx.lineWidth = 1 + random() * 5;

        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.quadraticCurveTo(
            controlX,
            controlY,
            endX,
            endY
        );
        ctx.stroke();
    }

    // Soften the entire texture with a final radial mask.
    ctx.globalCompositeOperation = "destination-in";

    const mask = ctx.createRadialGradient(
        center, center, size * 0.12,
        center, center, size * 0.49
    );

    mask.addColorStop(0, "rgba(255,255,255,1)");
    mask.addColorStop(0.65, "rgba(255,255,255,0.9)");
    mask.addColorStop(1, "rgba(255,255,255,0)");

    ctx.fillStyle = mask;
    ctx.fillRect(0, 0, size, size);

    textureCache.set(nebula.seed, canvas);

    return canvas;
}

export function drawNebulas(
    ctx: CanvasRenderingContext2D,
    camera: Camera
) {
    ctx.save();

    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 0.65;

    for(const nebula of nebulas) {
        const projected = camera.project([
            nebula.x,
            nebula.y,
            nebula.z,
        ]);

        if(!projected) continue;

        const screenRadius = nebula.radius * projected.scale;

        if(screenRadius < 8) continue;

        const texture = createNebulaTexture(nebula);

        // ctx.globalAlpha = 1;

        ctx.drawImage(
            texture,
            projected.x - screenRadius,
            projected.y - screenRadius,
            screenRadius * 2,
            screenRadius * 2
        );
    }

    ctx.restore();
}
