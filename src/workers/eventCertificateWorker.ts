import cron from 'node-cron';
import { processEventCertificates } from '../services/eventCertificateService';

export function startEventCertificateWorker() {
  cron.schedule('*/5 * * * *', async () => {
    try { await processEventCertificates(); }
    catch (error) { console.error('[Event certificates] Worker failed', error); }
  }, { noOverlap: true });
}
