#!/bin/sh

remote_name="$1"
remote_url="$2"

case "$remote_url" in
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
    echo "  公开发布需要明确授权和快照内容检查。"
    echo "  公开仓库的 git 历史推上去就永久留在公网，force-push 也收不回来。"
    echo ""
    echo "  确实要发公开库：  DSH_ALLOW_PUBLIC_PUSH=1 git push $remote_name <分支>"
    echo ""
    exit 1 ;;
esac

exit 0
