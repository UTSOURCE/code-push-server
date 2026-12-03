import { Logger, logger as rootLogger } from 'kv-logger';
import _ from 'lodash';
import { Op, UniqueConstraintError } from 'sequelize';
import { Deployments } from '../../models/deployments';
import { DeploymentsVersions } from '../../models/deployments_versions';
import { LogReportDeploy } from '../../models/log_report_deploy';
import { LogReportDownload } from '../../models/log_report_download';
import { Packages } from '../../models/packages';
import { PackagesDiff } from '../../models/packages_diff';
import { PackagesMetrics } from '../../models/packages_metrics';
import { AppError } from '../app-error';
import { config } from '../config';
import { DEPLOYMENT_FAILED, DEPLOYMENT_SUCCEEDED } from '../const';
import { parseVersion, getBlobDownloadUrl } from '../utils/common';
import { redisClient, sequelize } from '../utils/connections';

const UPDATE_CHECK = 'UPDATE_CHECK';
const CHOSEN_MAN = 'CHOSEN_MAN';
const EXPIRED = 600;

interface UpdateCheckInfo {
    packageId: number;
    downloadURL: string;
    downloadUrl: string;
    description: string;
    isAvailable: boolean;
    isDisabled: boolean;
    isMandatory: boolean;
    appVersion: string;
    targetBinaryRange: string;
    packageHash: string;
    label: string;
    packageSize: number;
    updateAppVersion: boolean;
    shouldRunBinaryVersion: boolean;
    rollout: number;
}

class ClientManager {
    /**
     * 读缓存：redis 只是加速层，任何失败都降级为“未命中”去查数据库。
     * 否则 redis 一宕机，App 的 update_check 就整体不可用（单点故障）。
     */
    private async cacheGet(key: string, logger?: Logger): Promise<string | null> {
        const log = logger || rootLogger;
        try {
            return await redisClient.get(key);
        } catch (e) {
            log.warn &&
                log.warn('redis cache get failed, fallback to db', {
                    key,
                    error: e && e.message ? e.message : String(e),
                });
            return null;
        }
    }

    /**
     * 写缓存：吞掉所有失败。redisClient.setEx 返回 Promise，若只包在 try/catch 里
     * 无法捕获异步 rejection —— 未捕获 rejection 会让 Node 进程直接退出。
     */
    private cacheSetEx(key: string, ttl: number, value: string, logger?: Logger): Promise<void> {
        const log = logger || rootLogger;
        try {
            return redisClient
                .setEx(key, ttl, value)
                .then(() => undefined)
                .catch((e) => {
                    log.warn &&
                        log.warn('redis cache set failed', {
                            key,
                            error: e && e.message ? e.message : String(e),
                        });
                });
        } catch (e) {
            log.warn &&
                log.warn('redis cache set threw synchronously', {
                    key,
                    error: e && e.message ? e.message : String(e),
                });
            return Promise.resolve();
        }
    }

    private getUpdateCheckCacheKey(deploymentKey, appVersion, label, packageHash) {
        return [UPDATE_CHECK, deploymentKey, appVersion, label, packageHash].join(':');
    }

    clearUpdateCheckCache(deploymentKey, appVersion, label, packageHash, logger: Logger) {
        logger.info('clear cache Deployments key', {
            key: deploymentKey,
        });
        const redisCacheKey = this.getUpdateCheckCacheKey(
            deploymentKey,
            appVersion,
            label,
            packageHash,
        );
        return redisClient
            .keys(redisCacheKey)
            .then((data) => {
                if (_.isArray(data)) {
                    return Promise.all(
                        data.map((key) => {
                            return redisClient.del(key);
                        }),
                    );
                }
                return null;
            })
            .catch((e) => {
                // 缓存清理是尽力而为：调用处是 fire-and-forget（delay(...).then(...) 无 catch），
                // redis 断线时 keys/del 会 reject，未捕获 rejection 会直接终止 Node 进程。
                // 这里自行兜底并留痕，缓存最多短暂不一致（2.5s 后本就会自然失效）。
                logger.warn &&
                    logger.warn('clear update check cache failed', {
                        key: redisCacheKey,
                        error: e && e.message ? e.message : String(e),
                    });
                return null;
            });
    }

    updateCheckFromCache(
        deploymentKey: string,
        appVersion: string,
        label: string,
        packageHash: string,
        clientUniqueId: string,
        logger: Logger,
    ) {
        if (!config.common.updateCheckCache) {
            return this.updateCheck(
                deploymentKey,
                appVersion,
                label,
                packageHash,
                clientUniqueId,
                logger,
            );
        }
        const redisCacheKey = this.getUpdateCheckCacheKey(
            deploymentKey,
            appVersion,
            label,
            packageHash,
        );
        return this.cacheGet(redisCacheKey, logger).then((data) => {
            if (data) {
                try {
                    logger.debug('updateCheckFromCache read from cache');
                    const obj = JSON.parse(data) as UpdateCheckInfo;
                    return obj;
                } catch (e) {
                    // do nothing
                }
            }
            return this.updateCheck(
                deploymentKey,
                appVersion,
                label,
                packageHash,
                clientUniqueId,
                logger,
            ).then((rs) => {
                try {
                    logger.debug('updateCheckFromCache read from db');
                    const strRs = JSON.stringify(rs);
                    this.cacheSetEx(redisCacheKey, EXPIRED, strRs, logger);
                } catch (e) {
                    // do nothing
                }
                return rs;
            });
        });
    }

    private getChosenManCacheKey(packageId, rollout, clientUniqueId) {
        return [CHOSEN_MAN, packageId, rollout, clientUniqueId].join(':');
    }

    private random(rollout) {
        const r = Math.ceil(Math.random() * 10000);
        if (r < rollout * 100) {
            return Promise.resolve(true);
        }
        return Promise.resolve(false);
    }

    chosenMan(packageId, rollout, clientUniqueId: string) {
        if (rollout >= 100) {
            return Promise.resolve(true);
        }
        const rolloutClientUniqueIdCache = _.get(
            config,
            'common.rolloutClientUniqueIdCache',
            false,
        );
        if (rolloutClientUniqueIdCache === false) {
            return this.random(rollout);
        }
        const redisCacheKey = this.getChosenManCacheKey(packageId, rollout, clientUniqueId);
        return this.cacheGet(redisCacheKey).then((data) => {
            if (data === '1') {
                return true;
            }
            if (data === '2') {
                return false;
            }
            return this.random(rollout).then((r) => {
                return this.cacheSetEx(redisCacheKey, 60 * 60 * 24 * 7, r ? '1' : '2').then(() => {
                    return r;
                });
            });
        });
    }

    // eslint-disable-next-line max-lines-per-function
    private updateCheck(
        deploymentKey: string,
        appVersion: string,
        label: string,
        packageHash: string,
        clientUniqueId: string,
        logger: Logger,
    ) {
        const rs: UpdateCheckInfo = {
            packageId: 0,
            downloadURL: '',
            downloadUrl: '',
            description: '',
            isAvailable: false,
            isDisabled: true,
            isMandatory: false,
            appVersion,
            targetBinaryRange: '',
            packageHash: '',
            label: '',
            packageSize: 0,
            updateAppVersion: false,
            shouldRunBinaryVersion: false,
            rollout: 100,
        };
        if (_.isEmpty(deploymentKey) || _.isEmpty(appVersion)) {
            return Promise.reject(new AppError('please input deploymentKey and appVersion'));
        }
        return Deployments.findOne({ where: { deployment_key: deploymentKey } })
            .then((dep) => {
                if (_.isEmpty(dep)) {
                    throw new AppError('Not found deployment, check deployment key is right.');
                }
                const version = parseVersion(appVersion);
                return DeploymentsVersions.findAll({
                    where: {
                        deployment_id: dep.id,
                        min_version: { [Op.lte]: version },
                        max_version: { [Op.gt]: version },
                    },
                }).then((deploymentsVersionsMore) => {
                    const item = _.last(_.sortBy(deploymentsVersionsMore, 'created_at'));
                    logger.debug({
                        item,
                    });
                    return item;
                });
            })
            .then((deploymentsVersions) => {
                const packageId = _.get(deploymentsVersions, 'current_package_id', 0);
                if (_.eq(packageId, 0)) {
                    return undefined;
                }
                return Packages.findByPk(packageId)
                    .then((packages) => {
                        if (
                            packages &&
                            _.eq(packages.deployment_id, deploymentsVersions.deployment_id) &&
                            !_.eq(packages.package_hash, packageHash)
                        ) {
                            rs.packageId = packageId;
                            rs.targetBinaryRange = deploymentsVersions.app_version;
                            rs.downloadURL = getBlobDownloadUrl(packages.blob_url);
                            rs.downloadUrl = rs.downloadURL;
                            rs.description = _.get(packages, 'description', '');
                            rs.isAvailable = !_.eq(packages.is_disabled, 1);
                            rs.isDisabled = !!_.eq(packages.is_disabled, 1);
                            rs.isMandatory = !!_.eq(packages.is_mandatory, 1);
                            rs.appVersion = appVersion;
                            rs.packageHash = _.get(packages, 'package_hash', '');
                            rs.label = _.get(packages, 'label', '');
                            rs.packageSize = _.get(packages, 'size', 0);
                            rs.rollout = _.get(packages, 'rollout', 100);
                        }
                        return packages;
                    })
                    .then((packages) => {
                        // 尝试增量更新
                        if (
                            packageHash &&
                            !_.isEmpty(packages) &&
                            !_.eq(_.get(packages, 'package_hash', ''), packageHash)
                        ) {
                            return PackagesDiff.findOne({
                                where: {
                                    package_id: packages.id,
                                    diff_against_package_hash: packageHash,
                                },
                            }).then((diffPackage) => {
                                if (!_.isEmpty(diffPackage)) {
                                    rs.downloadURL = getBlobDownloadUrl(
                                        _.get(diffPackage, 'diff_blob_url'),
                                    );
                                    rs.downloadUrl = getBlobDownloadUrl(
                                        _.get(diffPackage, 'diff_blob_url'),
                                    );
                                    rs.packageSize = _.get(diffPackage, 'diff_size', 0);
                                }
                            });
                        }
                        return undefined;
                    });
            })
            .then(() => {
                return rs;
            });
    }

    /**
     * 上报统计用的包定位：老客户端可能不带 label，仅带 app_version。
     * 优先按 (deployment_key, label) 精确匹配；label 缺失时按 app_version
     * 找对应 deployment version 的 current_package_id，再退回 deployment
     * 的 last_deployment_version_id。任何一步失败都返回 undefined 让调用方跳过，
     * 不影响上报接口返回 OK。
     */
    private async getPackagesForReport(deploymentKey, label, others, logger: Logger) {
        if (_.isEmpty(deploymentKey)) {
            return undefined;
        }
        if (!_.isEmpty(label)) {
            try {
                return await this.getPackagesInfo(deploymentKey, label);
            } catch (e) {
                logger && logger.warn && logger.warn('getPackagesForReport: label lookup failed', {
                    deploymentKey,
                    label,
                    error: e && e.message ? e.message : String(e),
                });
                return undefined;
            }
        }
        const appVersion = _.get(others, 'app_version');
        const dep = await Deployments.findOne({ where: { deployment_key: deploymentKey } });
        if (_.isEmpty(dep)) {
            logger && logger.warn && logger.warn('getPackagesForReport: deployment not found', {
                deploymentKey,
            });
            return undefined;
        }
        // 注意：DeploymentsVersions 的 id / last_deployment_version_id 是“版本记录 id”，
        // 不是 package id；真正的包 id 在其 current_package_id 字段。
        let dv;
        if (!_.isEmpty(appVersion)) {
            dv = await DeploymentsVersions.findOne({
                where: { deployment_id: dep.id, app_version: appVersion },
            });
        }
        if (_.isEmpty(dv)) {
            dv = await DeploymentsVersions.findByPk(_.get(dep, 'last_deployment_version_id'));
        }
        const packageId = _.get(dv, 'current_package_id', 0);
        if (!packageId || Number(packageId) < 0) {
            logger && logger.warn && logger.warn('getPackagesForReport: no current package', {
                deploymentKey,
                appVersion,
            });
            return undefined;
        }
        const pkg = await Packages.findByPk(Number(packageId));
        if (_.isEmpty(pkg) || !_.eq(pkg.deployment_id, dep.id)) {
            return undefined;
        }
        return pkg;
    }

    private getPackagesInfo(deploymentKey, label) {
        if (_.isEmpty(deploymentKey) || _.isEmpty(label)) {
            return Promise.reject(new AppError('please input deploymentKey and label'));
        }
        return Deployments.findOne({ where: { deployment_key: deploymentKey } })
            .then((dep) => {
                if (_.isEmpty(dep)) {
                    throw new AppError('does not found deployment');
                }
                return Packages.findOne({ where: { deployment_id: dep.id, label } });
            })
            .then((packages) => {
                if (_.isEmpty(packages)) {
                    throw new AppError('does not found packages');
                }
                return packages;
            });
    }

    async recordDownloadReceipt(deploymentKey: string, label: string, clientId: string, receipt: string) {
        const pkg = await this.getPackagesInfo(deploymentKey, label);
        await sequelize.transaction(async transaction => {
            try {
                await sequelize.query(
                    'INSERT INTO download_receipts (package_id, receipt_id) VALUES (?, UNHEX(?))',
                    { replacements: [pkg.id, receipt], transaction },
                );
            } catch (err) {
                if (err instanceof UniqueConstraintError) return;
                throw err;
            }
            const metrics = await PackagesMetrics.findOne({ where: { package_id: pkg.id }, transaction });
            if (!metrics) throw new Error('Download metrics unavailable');
            await metrics.increment('downloaded', { transaction });
            await LogReportDownload.create({ package_id: pkg.id, client_unique_id: clientId }, { transaction });
        });
    }

    reportStatusDownload(deploymentKey, label, clientUniqueId, others?, logger?: Logger) {
        return this.getPackagesForReport(deploymentKey, label, others, logger).then((packages) => {
            if (_.isEmpty(packages)) {
                return undefined;
            }
            return Promise.all([
                PackagesMetrics.findOne({ where: { package_id: packages.id } }).then((metrics) => {
                    if (metrics) {
                        return metrics.increment('downloaded');
                    }
                    return undefined;
                }),
                LogReportDownload.create({
                    package_id: packages.id,
                    client_unique_id: clientUniqueId,
                }),
            ]);
        });
    }

    reportStatusDeploy(deploymentKey: string, label, clientUniqueId: string, others, logger?: Logger) {
        return this.getPackagesForReport(deploymentKey, label, others, logger).then((packages) => {
            if (_.isEmpty(packages)) {
                return undefined;
            }
            const statusText = _.get(others, 'status');
            let status = 0;
            if (_.eq(statusText, 'DeploymentSucceeded')) {
                status = DEPLOYMENT_SUCCEEDED;
            } else if (_.eq(statusText, 'DeploymentFailed')) {
                status = DEPLOYMENT_FAILED;
            }
            const packageId = packages.id;
            // 新路由 /v0.1/public/codepush 的客户端用下划线字段，老路由 /reportStatus 用驼峰；
            // 之前只读驼峰，导致新客户端的 previous_label/previous_deployment_key 一直存空，
            // 「设备从哪个版本升级」的统计缺失。两种命名都兼容。
            const previousDeploymentKey =
                _.get(others, 'previousDeploymentKey') ||
                _.get(others, 'previous_deployment_key');
            const previousLabel =
                _.get(others, 'previousLabelOrAppVersion') ||
                _.get(others, 'previous_label_or_app_version');
            if (status > 0) {
                return Promise.all([
                    LogReportDeploy.create({
                        package_id: packageId,
                        client_unique_id: clientUniqueId,
                        previous_label: previousLabel,
                        previous_deployment_key: previousDeploymentKey,
                        status,
                    }),
                    PackagesMetrics.findOne({ where: { package_id: packageId } }).then(
                        (metrics) => {
                            if (_.isEmpty(metrics)) {
                                return undefined;
                            }
                            if (_.eq(status, DEPLOYMENT_SUCCEEDED)) {
                                return metrics.increment(['installed', 'active'], { by: 1 });
                            }
                            return metrics.increment(['installed', 'failed'], { by: 1 });
                        },
                    ),
                ]).then(() => {
                    if (previousDeploymentKey && previousLabel) {
                        return Deployments.findOne({
                            where: { deployment_key: previousDeploymentKey },
                        })
                            .then((dep) => {
                                if (_.isEmpty(dep)) {
                                    return undefined;
                                }
                                return Packages.findOne({
                                    where: { deployment_id: dep.id, label: previousLabel },
                                }).then((p) => {
                                    if (_.isEmpty(p)) {
                                        return undefined;
                                    }
                                    return PackagesMetrics.findOne({
                                        where: { package_id: p.id },
                                    });
                                });
                            })
                            .then((metrics) => {
                                if (metrics) {
                                    return metrics.decrement('active');
                                }
                                return undefined;
                            });
                    }
                    return undefined;
                });
            }
            return undefined;
        });
    }
}

export const clientManager = new ClientManager();
