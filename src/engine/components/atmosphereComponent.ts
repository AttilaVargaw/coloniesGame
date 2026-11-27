import { EntityComponent } from "../entities/entityComponent";

export type AtmosphereComponentOptions = {
    thickness?: number;
    skyColor?: string;
    rayleigh?: number;
    scaleHeight?: number;
    mieStrength?: number;
    mieAnisotropy?: number;
    multipleScatterStrength?: number;
    limbBrightening?: number;
    enabled?: boolean;
}

export class AtmosphereComponent extends EntityComponent {
    thickness: number;
    skyColor: string;
    rayleigh: number;
    scaleHeight: number;
    mieStrength: number;
    mieAnisotropy: number;
    multipleScatterStrength: number;
    limbBrightening: number;
    enabled: boolean;

    constructor(options: AtmosphereComponentOptions = {}) {
        super();
        this.thickness = options.thickness ?? 0;
        this.skyColor = options.skyColor ?? "#ffffff";
        this.rayleigh = options.rayleigh ?? 1.0;
        this.scaleHeight = options.scaleHeight ?? 0.0;
        this.mieStrength = options.mieStrength ?? 0.02;
        this.mieAnisotropy = options.mieAnisotropy ?? 0.76;
        this.multipleScatterStrength = options.multipleScatterStrength ?? 0.03;
        this.limbBrightening = options.limbBrightening ?? 1.0;
        this.enabled = options.enabled ?? true;
    }
}
