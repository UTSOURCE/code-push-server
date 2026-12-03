const assert = require('assert').strict;
const { randomBytes } = require('crypto');
const request = require('supertest')(require('../../../bin/app').app);
const { sequelize } = require('../../../bin/core/utils/connections');
const { LogReportDownload } = require('../../../bin/models/log_report_download');

describe('download receipt compatibility', function () {
    let deployment, pkg;
    const key = randomBytes(16).toString('hex');
    const receipt = () => randomBytes(16).toString('hex');
    const body = {deployment_key: key, client_unique_id: 'test-client', label: 'v1'};
    const post = id => request.post('/v0.1/public/codepush/report_status/download')
        .set('X-CodePush-Receipt-Id', id).send(body);
    const sql = (query, replacements) => sequelize.query(query, {replacements});
    const counts = async () => {
        const [[row]] = await sql('SELECT downloaded, (SELECT COUNT(*) FROM log_report_download WHERE package_id=?) AS logs FROM packages_metrics WHERE package_id=?', [pkg, pkg]);
        return [Number(row.downloaded), Number(row.logs)];
    };
    before(async function () {
        [deployment] = await sql('INSERT INTO deployments(deployment_key) VALUES (?)', [key]);
        [pkg] = await sql("INSERT INTO packages(deployment_id,label) VALUES (?, 'v1')", [deployment]);
        await sql('INSERT INTO packages_metrics(package_id) VALUES (?)', [pkg]);
    });
    after(async function () {
        for (const table of ['download_receipts','log_report_download','packages_metrics'])
            await sql('DELETE FROM ' + table + ' WHERE package_id=?', [pkg]);
        await sql('DELETE FROM packages WHERE id=?', [pkg]);
        await sql('DELETE FROM deployments WHERE id=?', [deployment]);
    });
    it('counts concurrent retries once and separate receipts separately, across both routes', async function () {
        const id = receipt();
        await Promise.all(Array.from({length:8}, () => post(id).expect(200)));
        await request.post('/reportStatus/download').set('X-CodePush-Receipt-Id', id)
            .send({deploymentKey:key, label:'v1', clientUniqueId:'test-client'}).expect(200);
        assert.deepEqual(await counts(), [1,1]);
        await post(receipt()).expect('X-CodePush-Download-Receipts','1').expect(200);
        assert.deepEqual(await counts(), [2,2]);
    });
    it('rolls back the counter and receipt on write failure and accepts the retry', async function () {
        const id = receipt(), before = await counts(), create = LogReportDownload.create;
        try {
            LogReportDownload.create = async () => { throw new Error('fixture unavailable'); };
            await post(id).expect(503);
        } finally { LogReportDownload.create = create; }
        assert.deepEqual(await counts(), before);
        await post(id).expect(200);
        assert.deepEqual(await counts(), before.map(n=>n+1));
    });
    it('rejects unknown deployments and labels before acknowledging a receipt', async function () {
        const before = await counts();
        for (const overrides of [{ deployment_key: receipt() }, { label: 'missing' }]) {
            await request.post('/v0.1/public/codepush/report_status/download')
                .set('X-CodePush-Receipt-Id', receipt()).send({ ...body, ...overrides }).expect(404);
        }
        assert.deepEqual(await counts(), before);
    });
    it('rejects malformed receipts and preserves unkeyed reporting', async function () {
        const before = await counts();
        await post('invalid').expect(400);
        assert.deepEqual(await counts(), before);
        for (let i=0;i<2;i++) await request.post('/v0.1/public/codepush/report_status/download').send(body).expect(200);
        for (let i=0;i<100;i++) {
            if ((await counts()).every((n,j)=>n===before[j]+2)) return;
            await new Promise(resolve=>setTimeout(resolve,20));
        }
        assert.fail('unkeyed reports did not settle');
    });
});
