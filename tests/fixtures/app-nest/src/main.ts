import { AppService } from "./app.service.js";

const service = new AppService();
process.stdout.write(`${service.ping()}\n`);
