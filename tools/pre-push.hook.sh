#!/bin/sh
# ★★★ 2026-10-23（D314）：发布分级 —— 改动先到私有仓库审查，审查通过才上公开仓库。
#
# 病（要防的是什么）：
#   公开仓库的 git 历史**一旦推上去就永久留在公网**（force-push 也删不掉别人的 clone / 镜像 / 搜索引擎缓存）。
#   而本项目的开发过程里必然有"推完就发现错了"的提交。
#   ⇒ 所以"推错远端"不是小失误，是**不可撤销**的那一类。
#
# 现状（本钩子装好时的配置）：
#   · remote.pushDefault = private  ⇒ 裸 `git push` 已经默认走私有库
#   · 但 `git push origin ...` 仍然直达公开库 —— 而"手滑打全名"恰恰是最常见的形态
#   ⇒ 裸 push 兜不住它，必须在这一层拦。
#
# 判据：**默认安全 = 不用记住任何事也不会出事。**
#   "记得别推 origin" 靠自律 ⇒ 迟早失手；把 origin 变成"必须显式解锁" ⇒ 忘不掉也错不了。
#
# 如何真的发布到公开库（审查通过后）：
#   DSH_ALLOW_PUBLIC_PUSH=1 git push origin main
#
# ★ 只拦**这个仓库**、只拦**公开那个远端**；私有远端与其它远端一律放行。

remote_name="$1"
remote_url="$2"

case "$remote_url" in
  *dsh-ledger-memory-private*)
    exit 0 ;;
  *github.com*18477514055/dsh-ledger-memory*)
    if [ "$DSH_ALLOW_PUBLIC_PUSH" = "1" ]; then
      # --- 白名单闸门（D393）：解锁不等于免检 ---
      # 推上去的这棵树里，不许有带台账条目前缀的文件（.publicallow.json 里登记的例外除外）。
      # 判据由 tools/public-tree.mjs --guard 提供；没扫到任何 ref 时退化为 guard HEAD（fail-closed）。
      GUARD_FAIL=0
      GUARD_N=0
      while read -r lref lsha rref rsha; do
        GUARD_N=$((GUARD_N + 1))
        case "$lsha" in ''|0000000000000000000000000000000000000000) continue ;; esac
        node "$(git rev-parse --show-toplevel)/tools/public-tree.mjs" --guard "$lsha" || GUARD_FAIL=1
      done
      if [ "$GUARD_N" = "0" ]; then
        node "$(git rev-parse --show-toplevel)/tools/public-tree.mjs" --guard HEAD || GUARD_FAIL=1
      fi
      if [ "$GUARD_FAIL" != "0" ]; then
        echo ""
        echo "✗ REFUSED：要推的这棵树里带着台账条目正文。解锁只解除\"允许推公开库\"，不解除\"内容检查\"。"
        echo "  先构建干净树：node tools/public-tree.mjs --build <目录>，或直接 node tools/public-sync.mjs --apply"
        echo ""
        exit 1
      fi
      echo "→ 已显式解锁（DSH_ALLOW_PUBLIC_PUSH=1）：允许推送公开仓库 $remote_name"
      exit 0
    fi
    echo ""
    echo "✗ 拦下了：这次要把提交推到**公开仓库**（$remote_name = $remote_url）"
    echo ""
    echo "  本项目的规矩是：改动先进私有仓库审查，通过后才上公开仓库。"
    echo "  公开仓库的 git 历史推上去就永久留在公网，force-push 也收不回来。"
    echo ""
    echo "  想推到私有仓库：  git push            （pushDefault 已经是 private）"
    echo "  确实要发公开库：  DSH_ALLOW_PUBLIC_PUSH=1 git push $remote_name <分支>"
    echo ""
    exit 1 ;;
esac

exit 0
