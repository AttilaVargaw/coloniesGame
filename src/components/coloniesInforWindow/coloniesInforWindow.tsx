import { LabelComponent } from "@engine/components/label";
import { DialogContent, DialogTitle, Dialog, DialogHeader } from "../ui/dialog";
import { IndustryComponent } from "@game/components/industryComponent";
import { useEffect, useState } from "react";
import { useGameEvent } from "@/hooks/useGameEvent";
import { SelectionChangedEvent } from "@/engine/lib/events";
import { TabsTrigger } from "../ui/tabs";
import { DialogInner } from "./DialogInner";
import { GameDialogTabs } from "./DialogTabs";
import { Entity } from "@/engine/entities/entity";
import { InfoComponent } from "@/engine/components/infoComponent";
import { PatronGoodInfo } from "./patronGoodInfo";
import { useGameEngine } from "@/hooks/useGameContext";
import { IndustrySystem } from "@/game/systems/industrySystem";
// import { PatronGoodInfo } from "./patronGoodInfo";

type ColonySnapshot = {
    industry: Omit<IndustryComponent, "entity">;
    label: Omit<LabelComponent, "entity">;
    id: string;
    info?: Omit<InfoComponent, "entity">
};

function createColonySnapshot(entity: Entity): ColonySnapshot | null {
    const industryComponent = entity.getComponent(IndustryComponent);
    const labelComponent = entity.getComponent(LabelComponent);
    const infoComponent = entity.getComponent(InfoComponent);

    if(!industryComponent || !labelComponent) {
        return null;
    }

    //oxlint-disable-next-line
    const { entity: _, dispose: _dispose, ...industry } = industryComponent;

    //oxlint-disable-next-line
    const { entity: __, dispose: __dispose, ...label } = labelComponent;

    let info

    if(infoComponent) {
        //oxlint-disable-next-line
        const { entity: ___entity, dispose, ...rest } = infoComponent;

        info = rest
    }

    return {
        id: entity.id,
        industry,
        label,
        info
    };
}

export function ColoniesInforWindow() {
    const [currentData, setCurrentData] = useState<ColonySnapshot | null>(null);

    const game = useGameEngine()

    useEffect(() => {
        if(game) {
            function updateHandler(industry: IndustryComponent) {
                setCurrentData(current => {
                    if(!current || current.id !== industry.entityId) {
                        return current;
                    }
                    console.log("update ui")

                    return createColonySnapshot(industry.entity!);
                });

            }

            const industrySystem = game!.getSystem(IndustrySystem)!
            industrySystem.subscribeToInstantUpdate(updateHandler)

            return () => {
                industrySystem.unsubscribeToInstantUpdate(updateHandler)
            }
        }
    }, [game])

    useGameEvent(SelectionChangedEvent, ({ type, data }) => {
        if(type === "colony" && data) {
            setCurrentData(createColonySnapshot(data));
        } else {
            setCurrentData(null);
        }
    });

    return <Dialog modal={false} open={!!currentData}>
        <DialogContent className="bg-[#1c1c1c] text-white min-w-7xl" onCloseButtonClick={() => {
            setCurrentData(null)
            // setIndustry(null)
        }}>
            <DialogHeader>
                <DialogTitle>{currentData?.label.text}</DialogTitle>
            </DialogHeader>
            <div style={{
                height: "75vh",
            }}>
                {currentData?.info && <PatronGoodInfo info={currentData.info} />}
                <GameDialogTabs
                    triggers={[
                        <TabsTrigger key="summary" value="summary">Summary</TabsTrigger>,
                        <TabsTrigger key="population" value="population">Population</TabsTrigger>,
                        <TabsTrigger key="warehouse" value="warehouse">Warehouse</TabsTrigger>,
                        <TabsTrigger key="industry" value="industry">Industry</TabsTrigger>,
                        <TabsTrigger key="trade" value="trade">Trade</TabsTrigger>,
                        <TabsTrigger key="migration" value="migration">Migration</TabsTrigger>,
                    ]}
                >
                    {currentData && <DialogInner industry={currentData.industry} />}
                </GameDialogTabs>
            </div>
        </DialogContent>
    </Dialog >
}