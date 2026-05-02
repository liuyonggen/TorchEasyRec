/**
 * 蚂蚁森林自动收能量 - AutoJS 插件
 *
 * 运行环境：Auto.js Pro / AutoX.js（Android），需开启「无障碍服务」。
 * 原理：通过 Android AccessibilityService 模拟点击，不修改支付宝、不需要 root。
 *
 * 使用方法：
 *   1. 在 Android 手机安装 Auto.js Pro 或 AutoX.js。
 *   2. 把本文件放到 /sdcard/脚本/ 目录，或直接在 App 内新建脚本粘贴本文件内容。
 *   3. 打开支付宝并登录。
 *   4. 在 AutoJS 中运行本脚本，按提示授予「无障碍」与「悬浮窗」权限。
 *
 * 功能：
 *   - 自动收取自家成熟的绿色能量球
 *   - 自动遍历好友森林，收取可收取的能量
 *   - 支持循环运行（默认每 30 分钟一轮）
 */

"auto";

// ========== 用户配置 ==========
const CONFIG = {
    collectOwn: true,             // 收取自己的能量
    collectFriends: true,         // 收取好友的能量
    clickInterval: 350,           // 单次点击后的间隔 (ms)
    swipeDuration: 600,           // 列表滑动时长 (ms)
    pageWaitMs: 2500,             // 页面切换等待 (ms)
    maxFriendScrolls: 40,         // 好友列表最大滑动次数（防止死循环）
    loopForever: true,            // 是否循环运行
    loopIntervalMs: 30 * 60 * 1000, // 循环间隔（ms）：默认 30 分钟
};
// ===============================

const ALIPAY_PKG = "com.eg.android.AlipayGphone";
const ANT_FOREST_URI = "alipays://platformapi/startapp?appId=60000002";

// -------- 通用工具 --------
function log_(msg) {
    const t = new Date();
    const hh = String(t.getHours()).padStart(2, "0");
    const mm = String(t.getMinutes()).padStart(2, "0");
    const ss = String(t.getSeconds()).padStart(2, "0");
    console.log(`[${hh}:${mm}:${ss}] ${msg}`);
}

function jitterSleep(ms) {
    sleep(ms + Math.floor(Math.random() * 200));
}

function clickRect(rect) {
    click(rect.centerX(), rect.centerY());
}

function safeClick(node) {
    if (!node) return false;
    if (node.clickable()) {
        node.click();
    } else {
        clickRect(node.bounds());
    }
    return true;
}

// -------- 启动支付宝森林 --------
function openAntForest() {
    log_("启动蚂蚁森林…");
    app.startActivity({
        action: "android.intent.action.VIEW",
        data: ANT_FOREST_URI,
    });
    // 等待主界面加载：以「找能量」按钮或「蚂蚁森林」标题作为标志
    const ok = textMatches(/(找能量|蚂蚁森林|去保护)/).findOne(15000);
    if (!ok) {
        log_("蚂蚁森林未能加载，跳过本轮。");
        return false;
    }
    jitterSleep(CONFIG.pageWaitMs);
    return true;
}

// -------- 收取自家成熟能量 --------
function collectOwnEnergy() {
    log_("开始收取自家能量…");
    let total = 0;

    // 策略 A：直接寻找能量球文本（如 "136g", "25g"）
    for (let pass = 0; pass < 3; pass++) {
        const bubbles = textMatches(/^\d+g$/).find();
        if (bubbles.empty()) break;
        bubbles.forEach(b => {
            const r = b.bounds();
            // 只点击位于上半屏的能量球（树上）
            if (r.centerY() < device.height * 0.65) {
                clickRect(r);
                total++;
                jitterSleep(CONFIG.clickInterval);
            }
        });
    }

    // 策略 B：连续点击「找能量」按钮直到无新球
    const findBtn = text("找能量").findOne(2000);
    if (findBtn) {
        for (let i = 0; i < 8; i++) {
            const b = text("找能量").findOne(800);
            if (!b) break;
            safeClick(b);
            jitterSleep(CONFIG.clickInterval + 150);
        }
    }

    log_(`自家能量收取完成（约点击 ${total} 个球）。`);
}

// -------- 进入好友排行榜 --------
function openFriendsRanking() {
    let entry =
        text("查看更多好友").findOne(1500) ||
        text("排行榜").findOne(1500) ||
        desc("排行榜").findOne(1500);

    if (!entry) {
        // 在主页向下滑一点露出排行榜入口
        swipe(device.width / 2, device.height * 0.4,
              device.width / 2, device.height * 0.7, 500);
        jitterSleep(800);
        entry = text("排行榜").findOne(2000) || desc("排行榜").findOne(2000);
    }
    if (!entry) {
        log_("找不到排行榜入口。");
        return false;
    }
    safeClick(entry);
    jitterSleep(CONFIG.pageWaitMs);
    return true;
}

// -------- 收一个好友的能量（已进入其森林页） --------
function collectOnFriendPage() {
    let collected = 0;
    // 「收取TA的能量」按钮 / 直接点能量球
    for (let pass = 0; pass < 3; pass++) {
        const helpBtns = textMatches(/收取TA.*能量|帮收.*/).find();
        helpBtns.forEach(b => { safeClick(b); jitterSleep(CONFIG.clickInterval); collected++; });

        const bubbles = textMatches(/^\d+g$/).find();
        if (bubbles.empty() && helpBtns.empty()) break;
        bubbles.forEach(b => {
            const r = b.bounds();
            if (r.centerY() < device.height * 0.65) {
                clickRect(r);
                collected++;
                jitterSleep(CONFIG.clickInterval);
            }
        });
    }
    return collected;
}

// -------- 遍历好友列表收取 --------
function collectFromFriends() {
    log_("开始收取好友能量…");
    if (!openFriendsRanking()) return;

    const visited = new Set();
    let sameTopCount = 0;
    let lastTopName = "";

    for (let scrollIdx = 0; scrollIdx < CONFIG.maxFriendScrolls; scrollIdx++) {
        // 抓取本屏所有「可收取」标记的好友条目
        const items = textMatches(/.*g$/).find();
        // 通过其父容器的可点击区域进入好友森林
        let entered = 0;

        const candidates = textMatches(/收取/).find();
        candidates.forEach(node => {
            const r = node.bounds();
            const key = `${r.centerX()}_${r.centerY()}_${node.text()}`;
            if (visited.has(key)) return;
            visited.add(key);
            clickRect(r);
            jitterSleep(CONFIG.pageWaitMs);
            const got = collectOnFriendPage();
            log_(`  好友森林：收取 ${got} 个球。`);
            back();
            jitterSleep(1500);
            entered++;
        });

        // 记录顶部名字判断是否到达列表底部
        const topItem = textMatches(/^[^\d\s].{0,15}$/).findOne(500);
        const topName = topItem ? topItem.text() : "";
        if (topName && topName === lastTopName) {
            sameTopCount++;
            if (sameTopCount >= 2) {
                log_("已到列表底部。");
                break;
            }
        } else {
            sameTopCount = 0;
            lastTopName = topName;
        }

        // 向上滑动加载更多
        swipe(device.width / 2, device.height * 0.8,
              device.width / 2, device.height * 0.25,
              CONFIG.swipeDuration);
        jitterSleep(900);
    }

    // 返回自己的森林
    back();
    jitterSleep(1500);
}

// -------- 单轮执行 --------
function runOnce() {
    if (!openAntForest()) return;
    try {
        if (CONFIG.collectOwn) collectOwnEnergy();
    } catch (e) {
        log_("自家收取异常：" + e);
    }
    try {
        if (CONFIG.collectFriends) collectFromFriends();
    } catch (e) {
        log_("好友收取异常：" + e);
    }
    log_("本轮完成。");
}

// -------- 入口 --------
function main() {
    log_("等待无障碍服务…");
    auto.waitFor();
    device.keepScreenOn();

    do {
        try {
            runOnce();
        } catch (e) {
            log_("运行出错：" + e);
        }
        if (CONFIG.loopForever) {
            const minutes = Math.round(CONFIG.loopIntervalMs / 60000);
            log_(`休眠 ${minutes} 分钟后再次运行…`);
            sleep(CONFIG.loopIntervalMs);
        }
    } while (CONFIG.loopForever);

    log_("脚本结束。");
    device.cancelKeepingAwake();
}

main();
