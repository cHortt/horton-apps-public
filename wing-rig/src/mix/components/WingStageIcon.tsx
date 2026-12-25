import {
  AudioWaveform,
  Disc3,
  Drum,
  Guitar,
  Headphones,
  Mic,
  Piano,
  Radio,
  Timer,
  Users,
} from 'lucide-react';
import { resolveWingIconKind } from '../wingColors';

interface WingStageIconProps {
  icon?: number;
  label?: string;
  color?: string;
  className?: string;
}

export function WingStageIcon({ icon, label, color, className = 'w-5 h-5' }: WingStageIconProps) {
  const kind = resolveWingIconKind(icon, label);
  const style = color ? { color } : undefined;

  switch (kind) {
    case 'mic':
      return <Mic className={className} style={style} />;
    case 'vocals':
      return <Users className={className} style={style} />;
    case 'drums':
      return <Drum className={className} style={style} />;
    case 'bass':
    case 'guitar':
      return <Guitar className={className} style={style} />;
    case 'keys':
      return <Piano className={className} style={style} />;
    case 'synth':
      return <AudioWaveform className={className} style={style} />;
    case 'click':
      return <Timer className={className} style={style} />;
    case 'tracks':
      return <Disc3 className={className} style={style} />;
    case 'talkback':
      return <Radio className={className} style={style} />;
    default:
      return <Headphones className={className} style={style} />;
  }
}
