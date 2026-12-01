// The site's clock, in unix seconds. The mock board can run at another moment (?mockAt=), and every "ago" and countdown
// must read the same clock as the data, so they all ask here.
let offset = 0;

export function setClockOffset(seconds: number) {
  offset = seconds;
}

export const nowSec = () => Date.now() / 1000 + offset;
