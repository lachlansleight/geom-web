import { useState } from "react";
import GeomContainerEntity from "_realtime/geom/GeomContainerEntity";
import ConfigSliders from "../fields/ConfigSliders";
import NumberSliderField from "../fields/NumberSliderField";
import Vector3Field, { Axis } from "../fields/Vector3Field";
import { nowMarkerAgeDef, nowMarkerColorDef, nowMarkerShapeDefs } from "../paramDefs";

const toggleClass = (on: boolean) =>
    `border rounded px-2 py-0.5 ${
        on
            ? "border-rose-400 text-rose-300"
            : "border-white border-opacity-30 text-white text-opacity-60 hover:text-opacity-100"
    }`;

/**
 * Debug visualisation toggles. Unlike the other tabs these aren't pattern
 * params, so they survive pattern switches and the panel's reset button.
 *
 * Toggles are buttons rather than checkboxes: a focused <input> would swallow
 * the backtick / arrow-key shortcuts (see Renderer's key handler).
 */
const DebugTab = ({ geomContainer }: { geomContainer: GeomContainerEntity }): JSX.Element => {
    const config = geomContainer.config;

    const [showNowMarkers, setShowNowMarkers] = useState(config.showNowMarkers);
    const [followAudioCenter, setFollowAudioCenter] = useState(config.nowMarkerFollowAudioCenter);
    const [age, setAge] = useState(config.nowMarkerAge);
    const [color, setColor] = useState(() => {
        const c = config.nowMarkerColor;
        return { x: c.x, y: c.y, z: c.z };
    });

    const toggleNowMarkers = () => {
        const next = !config.showNowMarkers;
        config.showNowMarkers = next;
        setShowNowMarkers(next);
    };

    const toggleFollowAudioCenter = () => {
        const next = !config.nowMarkerFollowAudioCenter;
        if (!next) {
            // Unlocking: start from where the markers currently are, no jump
            config.nowMarkerAge = config.audioCenterAge;
            setAge(config.audioCenterAge);
        }
        config.nowMarkerFollowAudioCenter = next;
        setFollowAudioCenter(next);
    };

    // Dragging the slider takes manual control of the age
    const setManualAge = (v: number) => {
        config.nowMarkerAge = v;
        config.nowMarkerFollowAudioCenter = false;
        setAge(v);
        setFollowAudioCenter(false);
    };

    const setColorAxis = (axis: Axis, v: number) => {
        // Mutate in place — the config holds a live Vector3 instance
        config.nowMarkerColor[axis] = v;
        setColor(prev => ({ ...prev, [axis]: v }));
    };

    return (
        <div>
            <p className="text-white text-opacity-40 text-[10px] mb-2">
                markers: a rectangular ring collaring each cube of the slice that is
                &quot;marker age&quot; seconds old (0 = the slice being written right now).
                Locked to the audio centre age by default, which puts them on the slice
                reading &quot;now&quot;. Colour and length follow the current audio flicker.
            </p>
            <div className="flex justify-between items-center mb-3">
                <label className="text-white text-opacity-70 text-xs">markers</label>
                <button
                    className={toggleClass(showNowMarkers)}
                    aria-pressed={showNowMarkers}
                    onClick={toggleNowMarkers}
                >
                    {showNowMarkers ? "on" : "off"}
                </button>
            </div>
            <div className="flex justify-between items-center mb-2">
                <label className="text-white text-opacity-70 text-xs">
                    lock age to audio centre
                </label>
                <button
                    className={toggleClass(followAudioCenter)}
                    aria-pressed={followAudioCenter}
                    onClick={toggleFollowAudioCenter}
                >
                    {followAudioCenter ? "on" : "off"}
                </button>
            </div>
            <NumberSliderField
                def={nowMarkerAgeDef}
                value={followAudioCenter ? config.audioCenterAge : age}
                onChange={setManualAge}
            />
            <div className="mt-3">
                <ConfigSliders geomContainer={geomContainer} defs={nowMarkerShapeDefs} />
            </div>
            <div className="mt-3">
                <Vector3Field def={nowMarkerColorDef} value={color} onChange={setColorAxis} />
            </div>
        </div>
    );
};

export default DebugTab;
