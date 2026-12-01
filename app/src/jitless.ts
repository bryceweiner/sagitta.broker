// Zod without compiled validators: it never tries `new Function`, which the site's Content-Security-Policy refuses (and
// the browser reports as a violation even when Zod catches it). main.tsx imports this first, because Zod reads the
// setting when each schema is built, as @sagitta/api-types' modules load.
import { z } from "zod";

z.config({ jitless: true });
