"""蚂蚁森林自动收能量 - iOS 版（WebDriverAgent 驱动）

iOS 沙盒不允许第三方 App 通过无障碍接口操作其它 App，所以必须借助
苹果官方的 XCUITest 协议。WebDriverAgent (WDA) 是 Facebook/Appium
基于 XCUITest 实现的远程控制服务，把它装到 iPhone 上即可由 PC 端
通过 HTTP 控制设备。

环境准备：
  1. macOS + Xcode 14+，登录 Apple ID（免费 ID 也可，证书每 7 天过期）。
  2. iPhone 用数据线连接，开启「开发者模式」，信任电脑。
  3. clone WebDriverAgent: https://github.com/appium/WebDriverAgent
     用 Xcode 打开 .xcodeproj，把 WebDriverAgentRunner Target 的
     Signing 设置为你自己的 Team，编译并安装到 iPhone。
  4. PC 安装依赖：
       pip install facebook-wda tidevice
  5. 启动 WDA 端口转发（任选其一）：
       Mac:    iproxy 8100 8100
       通用:   tidevice wdaproxy -B com.facebook.WebDriverAgentRunner.xctrunner --port 8100
  6. 浏览器打开 http://localhost:8100/status 看到 JSON 即就绪。

运行：
  python auto_energy_ios.py                     # 单轮
  python auto_energy_ios.py --loop              # 每 30 分钟一轮
  python auto_energy_ios.py --no-friends        # 只收自家
"""

from __future__ import annotations

import argparse
import logging
import random
import time

import wda


ALIPAY_BUNDLE_ID = "com.alipay.iphoneclient"
ANT_FOREST_URL = "alipays://platformapi/startapp?appId=60000002"

log = logging.getLogger("ant-forest-ios")


def jitter_sleep(seconds: float, jitter: float = 0.2) -> None:
    time.sleep(seconds + random.random() * jitter)


def open_ant_forest(c: wda.Client) -> wda.Session:
    log.info("启动支付宝并跳转蚂蚁森林…")
    s = c.session(ALIPAY_BUNDLE_ID, alert_action="accept")
    try:
        c.open_url(ANT_FOREST_URL)
    except Exception as e:
        log.warning("open_url 失败，尝试在 App 内手动入口：%s", e)

    deadline = time.time() + 15
    while time.time() < deadline:
        if s(predicate='label CONTAINS "找能量" OR label CONTAINS "蚂蚁森林"').exists:
            jitter_sleep(2.0)
            return s
        time.sleep(0.5)
    log.warning("蚂蚁森林页面未确认加载，继续尝试。")
    return s


def _click_bubbles_in_upper_area(s: wda.Session, click_interval: float) -> int:
    """点击屏幕上半部所有形如 \\d+g 的能量球文本。"""
    clicked = 0
    h = s.window_size().height
    bubbles = s(predicate='label MATCHES "^[0-9]+g$"')
    for i in range(bubbles.count):
        try:
            el = bubbles[i]
            r = el.bounds
            if r.y + r.height / 2 < h * 0.65:
                el.click()
                clicked += 1
                jitter_sleep(click_interval)
        except Exception as e:
            log.debug("点击失败：%s", e)
    return clicked


def collect_own_energy(s: wda.Session, click_interval: float) -> None:
    log.info("收取自家能量…")
    total = 0
    for _ in range(3):
        n = _click_bubbles_in_upper_area(s, click_interval)
        if n == 0:
            break
        total += n

    for _ in range(8):
        btn = s(label="找能量")
        if not btn.exists:
            break
        try:
            btn.click()
        except Exception:
            break
        jitter_sleep(click_interval + 0.15)
        total += _click_bubbles_in_upper_area(s, click_interval)
    log.info("自家收取完成（约点击 %d 个球）。", total)


def open_friends_ranking(s: wda.Session) -> bool:
    for label in ("查看更多好友", "排行榜"):
        el = s(label=label)
        if el.exists:
            el.click()
            jitter_sleep(2.5)
            return True
    return False


def collect_on_friend_page(s: wda.Session, click_interval: float) -> int:
    collected = 0
    for _ in range(3):
        any_clicked = False

        for pat in ('label MATCHES "收取TA.*能量"', 'label MATCHES "帮收.*"'):
            els = s(predicate=pat)
            for i in range(els.count):
                try:
                    els[i].click()
                    collected += 1
                    any_clicked = True
                    jitter_sleep(click_interval)
                except Exception:
                    pass

        if _click_bubbles_in_upper_area(s, click_interval):
            any_clicked = True
            collected += 1

        if not any_clicked:
            break
    return collected


def _go_back(s: wda.Session) -> None:
    back = s(label="返回")
    if back.exists:
        back.click()
    else:
        w, h = s.window_size().width, s.window_size().height
        s.swipe(0, h / 2, w / 2, h / 2, duration=0.3)


def collect_from_friends(
    s: wda.Session, max_scrolls: int, click_interval: float
) -> None:
    log.info("收取好友能量…")
    if not open_friends_ranking(s):
        log.warning("找不到排行榜入口，跳过好友收取。")
        return

    visited: set[str] = set()
    last_top = ""
    same_top_count = 0

    for _ in range(max_scrolls):
        candidates = s(predicate='label CONTAINS "收取"')
        for i in range(candidates.count):
            try:
                el = candidates[i]
                key = f"{el.label}@{round(el.bounds.y)}"
                if key in visited:
                    continue
                visited.add(key)
                el.click()
                jitter_sleep(2.5)
                got = collect_on_friend_page(s, click_interval)
                log.info("  好友森林：收 %d 个球", got)
                _go_back(s)
                jitter_sleep(1.5)
            except Exception as e:
                log.debug("好友收取失败：%s", e)

        top = s(predicate='label MATCHES ".+"')
        top_label = top[0].label if top.count else ""
        if top_label and top_label == last_top:
            same_top_count += 1
            if same_top_count >= 2:
                log.info("已到列表底部。")
                break
        else:
            same_top_count = 0
            last_top = top_label

        w, h = s.window_size().width, s.window_size().height
        s.swipe(w / 2, h * 0.8, w / 2, h * 0.25, duration=0.6)
        jitter_sleep(0.9)

    _go_back(s)
    jitter_sleep(1.5)


def run_once(c: wda.Client, args: argparse.Namespace) -> None:
    s = open_ant_forest(c)
    if args.collect_own:
        try:
            collect_own_energy(s, args.click_interval)
        except Exception:
            log.exception("自家收取异常")
    if args.collect_friends:
        try:
            collect_from_friends(s, args.max_friend_scrolls, args.click_interval)
        except Exception:
            log.exception("好友收取异常")
    log.info("本轮完成。")


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="蚂蚁森林 iOS 自动收能量 (WebDriverAgent)")
    p.add_argument("--wda-url", default="http://localhost:8100",
                   help="WebDriverAgent HTTP 地址")
    p.add_argument("--no-own", dest="collect_own", action="store_false",
                   help="不收自家能量")
    p.add_argument("--no-friends", dest="collect_friends", action="store_false",
                   help="不收好友能量")
    p.add_argument("--click-interval", type=float, default=0.4,
                   help="点击之间的间隔 (秒)")
    p.add_argument("--max-friend-scrolls", type=int, default=40,
                   help="好友列表最大滑动次数")
    p.add_argument("--loop", action="store_true", help="循环运行")
    p.add_argument("--loop-interval", type=int, default=30 * 60,
                   help="循环间隔 (秒)")
    p.add_argument("--log-level", default="INFO")
    return p.parse_args()


def main() -> None:
    args = parse_args()
    logging.basicConfig(
        level=args.log_level,
        format="[%(asctime)s] %(levelname)s %(message)s",
        datefmt="%H:%M:%S",
    )

    log.info("连接 WDA: %s", args.wda_url)
    c = wda.Client(args.wda_url)
    c.healthcheck()
    log.info("WDA 就绪。")

    while True:
        try:
            run_once(c, args)
        except Exception:
            log.exception("运行异常")
        if not args.loop:
            break
        log.info("休眠 %d 秒…", args.loop_interval)
        time.sleep(args.loop_interval)


if __name__ == "__main__":
    main()
