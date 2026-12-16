export type SoundEffect = 'bet' | 'win';
const listeners = new Set<(effect: SoundEffect) => void>();
export function playSoundEffect(effect: SoundEffect): void {
  for (const listener of listeners) listener(effect);
}
export function onSoundEffect(listener: (effect: SoundEffect) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
