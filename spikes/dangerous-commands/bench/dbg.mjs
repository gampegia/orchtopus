import { detect } from '../detect.mjs';
console.log(JSON.stringify(await detect(process.argv[2], process.argv[3] ?? 'Bash')));
process.exit(0);
