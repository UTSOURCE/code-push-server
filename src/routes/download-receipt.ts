import { RequestHandler } from 'express';
import { AppError } from '../core/app-error';
import { clientManager } from '../core/services/client-manager';

// Older clients have no receipt identifier and continue through the existing handler.
export const downloadReceipt: RequestHandler = async (req, res, next) => {
    const receipt = req.get('X-CodePush-Receipt-Id');
    if (receipt === undefined) return next();
    if (!/^[a-f0-9]{32}$/i.test(receipt)) {
        res.status(400).send('Invalid download receipt');
        return;
    }
    const body = req.body || {};
    const deployment = body.deployment_key || body.deploymentKey;
    const client = body.client_unique_id || body.clientUniqueId;
    if (typeof deployment !== 'string' || typeof body.label !== 'string' || !body.label ||
        typeof client !== 'string' || !client || client.length > 255) {
        res.status(400).send('Invalid download report');
        return;
    }
    try {
        await clientManager.recordDownloadReceipt(deployment, body.label, client, receipt);
        res.set('X-CodePush-Download-Receipts', '1').send('OK');
    } catch (err) {
        if (err instanceof AppError) res.status(404).send('Unknown deployment or label');
        else res.status(503).send('Download receipt could not be committed');
    }
};
