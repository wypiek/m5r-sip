/**
 * Everything the voice can say. The recordings in web/src/voice are made from
 * these texts by scripts/voice.py, so run that again after changing one.
 */
export const CLIPS = {
  welcome: 'Welcome to M5R support. Please choose a command with the keypad.',
  options: 'Press 1 to call an available staff member. Press 2 to leave a voice message. Press 3 to hang up.',
  connecting: "One moment, please. I'm putting you through to a staff member.",
  unavailable: "We're sorry, but no support agents are currently available.",
  hold: 'Nobody has picked up yet. Please stay on the line, or press 2 to leave a voice message.',
  record: 'Please leave your message after the tone. Choose send when you are done.',
  sent: 'Thank you. Your message has been sent. Goodbye.',
  'staff-welcome': 'Welcome to the M5R support desk. Please choose a command with the keypad.',
  'staff-options': 'Press 1 for callers on hold. Press 2 to call back someone who needs help. Press 3 to turn your own support calls on or off. Press 4 to open or close support. Press 5 to hang up.',
  holding: 'This caller is waiting. Press 1 to talk to them. Press 2 for the next caller. Press 0 to go back.',
  'nobody-holding': 'Nobody is on hold right now.',
  request: 'This person needs help. Press 1 to call them from the support number. Press 2 for the next person. Press 3 if this is taken care of. Press 0 to go back.',
  'no-requests': 'Nobody is waiting to be called back.',
  calling: "I'm calling them now.",
  'not-reached': "They can't be reached right now.",
  gone: 'That caller is no longer waiting.',
  'calls-on': 'Your support calls are now on.',
  'calls-off': 'Your support calls are now off.',
  open: 'Support is now open.',
  closed: 'Support is now closed. Callers can still leave a message.',
} as const;

export type Clip = keyof typeof CLIPS;
