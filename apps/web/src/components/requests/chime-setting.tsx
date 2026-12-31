import '../controls/register-controls.css';
import './chime-setting.css';

/** The chime checkbox's label. */
export const CHIME_LABEL = 'Play a chime when a new request arrives';

/** Said under the chime checkbox. */
export const CHIME_NOTE =
  'With or without the chime, each new request is shown on this page and announced.';

export interface ChimeSettingProps {
  readonly on: boolean;
  readonly onChange: (on: boolean) => void;
}

/** The chime setting: a native checkbox, and a note on what holds with and without the chime. */
export function ChimeSetting({ on, onChange }: ChimeSettingProps) {
  return (
    <div className="chime-setting">
      <label className="chime-choice">
        <input
          type="checkbox"
          checked={on}
          onChange={(event) => onChange(event.currentTarget.checked)}
        />
        <span>{CHIME_LABEL}</span>
      </label>
      <p className="register-note">{CHIME_NOTE}</p>
    </div>
  );
}
