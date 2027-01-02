# yomi の操作。make だけで一覧を出す。
SH := ./deploy/yomi.sh
export REPO REF FORCE N FOLLOW

.DEFAULT_GOAL := help
.PHONY: help setup deploy rollback restart stop status logs follow add list coverage backup doctor expose dev check

help: ## この一覧
	@echo '使い方：make <名前>'
	@grep -hE '^[a-z]+:.*## ' $(MAKEFILE_LIST) | sed -E 's/:.*## /\t/' | while IFS="$$(printf '\t')" read -r n d; do printf '  %-10s %s\n' "$$n" "$$d"; done

setup: ## 最初の1回。確認、自動起動の登録、デプロイ、Tailscale への公開
	@$(SH) setup

deploy: ## main の最新を出す。別の版なら REF=ブランチ名（手元のコミットは REF=HEAD）
	@$(SH) deploy

rollback: ## 1つ前の版に戻す
	@$(SH) rollback

restart: ## 起動し直す（通信は切れない）
	@$(SH) restart

stop: ## 止める
	@$(SH) stop

status: ## 動いている版と状態
	@$(SH) status

logs: ## ログ（行数は N=200）
	@$(SH) logs

follow: ## ログを流し続ける（Ctrl-C で終わる）
	@FOLLOW=1 $(SH) logs

add: ## 取り込む。REPO=smoltcp-rs/smoltcp（作り直しは FORCE=1）
	@$(SH) add

list: ## 取り込んだもの
	@$(SH) list

coverage: ## 定義につながる名前の割合。REPO=…
	@$(SH) coverage

backup: ## 予想とメモを data/backups/ に写す
	@$(SH) backup

doctor: ## 動かすのに必要なものがそろっているか
	@$(SH) doctor

expose: ## Tailscale で自分の端末に公開する
	@$(SH) expose

dev: ## 手元で作るとき。画面は http://localhost:5173
	@npm start & trap 'kill %1' EXIT; npm run dev

check: ## 型とテスト
	@npm run typecheck && npm test
