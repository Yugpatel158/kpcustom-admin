import { handleSchedule } from '@vercel/schedules';
import app from '../server.js';

export const POST = handleSchedule(async () => {
  if (app?.wa?.processQueue) {
    await app.wa.processQueue();
  }
});
