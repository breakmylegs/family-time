#!/bin/bash
# Starts the family's single-validator QBFT Besu (ADR 0014). On the first start it writes the
# genesis, with this node as the only validator, into the data volume; after that it reuses it.
# Gas is free (min-gas-price 0 and a zero base fee) but each block and call is capped at 50
# million, Cancun is on from block 0 (the contract needs it), and only the ETH, NET and WEB3 APIs
# answer: no QBFT, so nothing can vote in another validator and halt the chain.
#
# A genesis made before the 50 million block gas limit keeps its own limit; that is fine.
#
# The validator key comes from the Docker secret init.sh made. The test project has no secret,
# so it makes a throwaway key in its temporary data folder.
set -euo pipefail

DATA=${BESU_DATA:-/opt/besu/data}
BLOCK_SECONDS=${BLOCK_SECONDS:-5}
CHAIN_ID=${CHAIN_ID:-4242}
KEY=${BESU_NODE_KEY_FILE:-}

mkdir -p "$DATA"
if [ -z "$KEY" ]; then
  # The test project only: it sets no key file.
  KEY=$DATA/throwaway-key
  [ -s "$KEY" ] || od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$KEY"
  echo "start.sh: no validator key file set, so using a throwaway one (tests only)"
elif [ ! -r "$KEY" ] || [ ! -s "$KEY" ]; then
  echo "start.sh: the validator key $KEY is missing or empty. Run ./scripts/init.sh again." >&2
  exit 1
fi

if [ ! -s "$DATA/genesis.json" ]; then
  besu public-key export-address --node-private-key-file="$KEY" --to="$DATA/validator-address"
  printf '["%s"]' "$(tr -d '[:space:]' < "$DATA/validator-address")" > "$DATA/validators.json"
  extra=$(besu rlp encode --from="$DATA/validators.json" --type=QBFT_EXTRA_DATA | tr -d '[:space:]')
  cat > "$DATA/genesis.json.tmp" <<EOF
{
  "config": {
    "chainId": $CHAIN_ID,
    "berlinBlock": 0,
    "londonBlock": 0,
    "shanghaiTime": 0,
    "cancunTime": 0,
    "zeroBaseFee": true,
    "qbft": { "blockperiodseconds": $BLOCK_SECONDS, "epochlength": 30000, "requesttimeoutseconds": $((BLOCK_SECONDS * 2)) }
  },
  "nonce": "0x0",
  "timestamp": "0x0",
  "gasLimit": "0x2faf080",
  "difficulty": "0x1",
  "mixHash": "0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365",
  "coinbase": "0x0000000000000000000000000000000000000000",
  "alloc": {},
  "extraData": "$extra"
}
EOF
  mv "$DATA/genesis.json.tmp" "$DATA/genesis.json"
  echo "start.sh: wrote the genesis for validator $(cat "$DATA/validator-address")"
fi

# The node key must be the genesis validator, or this lone validator never proposes a block and the
# chain sits at block 0 with its RPC answering as if all were well (ADR 0026). Checked on every
# start, so a key replaced after the genesis was written is caught too. Only reads; it never
# rewrites a genesis.
check=$(mktemp -d)
besu --data-path="$check/data" public-key export-address --node-private-key-file="$KEY" --to="$check/address" >/dev/null
node_address=$(tr -d '[:space:]' < "$check/address" | tr 'A-F' 'a-f')
sed -n 's/.*"extraData"[[:space:]]*:[[:space:]]*"\(0x[0-9a-fA-F]*\)".*/\1/p' "$DATA/genesis.json" > "$check/extra"
validators=$(besu rlp decode --from="$check/extra" --type=QBFT_EXTRA_DATA 2>/dev/null | grep -oiE '0x[0-9a-f]{40}' | tr 'A-F' 'a-f' | tr '\n' ' ' || true)
rm -rf "$check"
echo "start.sh: this node's validator address is $node_address; the genesis validators are: ${validators:-none found}"
case " $validators " in
  *" $node_address "*) ;;
  *)
    echo "start.sh: this node's key is not a validator in $DATA/genesis.json, so the chain would never make a block. Is the key the one the genesis was written with? (ADR 0026)" >&2
    exit 1
    ;;
esac

# Drop root (ADR 0014, 0017). Started as root only to read the key secret, which Compose mounts
# root-only: the key is copied to a tmpfs that Besu's own user owns, the data folder is handed to
# that user, and Besu runs as it. If any step is not possible (an image without setpriv or the
# besu user), it carries on as root and says so, rather than leave the chain stopped.
RUN_AS=()
if [ "$(id -u)" = 0 ] && id besu >/dev/null 2>&1 && command -v setpriv >/dev/null 2>&1 && [ -d /run/besu ]; then
  if install -o besu -g besu -m 0400 "$KEY" /run/besu/node_key 2>/dev/null && chown -R besu:besu "$DATA" 2>/dev/null; then
    KEY=/run/besu/node_key
    RUN_AS=(setpriv --reuid=besu --regid=besu --init-groups --)
  else
    echo "start.sh: could not hand the key and data to the besu user, so Besu runs as root" >&2
  fi
fi

# Only the ledger signer may send transactions, when allowlist.sh has written the list. The test
# project has none, so any account may.
PERMS=()
ACCOUNTS=${PERMISSIONS_FILE:-/permissions/accounts.toml}
if [ -s "$ACCOUNTS" ]; then
  PERMS=(--permissions-accounts-config-file-enabled --permissions-accounts-config-file="$ACCOUNTS")
  echo "start.sh: account permissioning on, from $ACCOUNTS"
fi

# P2P is on but shut in (ADR 0026): Besu 26 starts its synchronizer only when P2P is enabled, and a
# QBFT validator's block production is switched on only by the synchronizer finishing its initial
# sync. With --p2p-enabled=false the node answers RPC but never makes a block. So P2P listens on the
# container's own loopback, which nothing outside the container can reach (and Compose publishes no
# P2P port), with discovery off and no peers allowed: no other node can ever connect.
exec "${RUN_AS[@]}" besu "${PERMS[@]}" \
  --data-path="$DATA/chain" \
  --genesis-file="$DATA/genesis.json" \
  --node-private-key-file="$KEY" \
  --min-gas-price=0 \
  --p2p-enabled=true \
  --p2p-host=127.0.0.1 \
  --p2p-interface=127.0.0.1 \
  --discovery-enabled=false \
  --max-peers=0 \
  --rpc-http-enabled \
  --rpc-http-host=0.0.0.0 \
  --rpc-http-port=8545 \
  --rpc-http-api=ETH,NET,WEB3 \
  --rpc-gas-cap=50000000 \
  --host-allowlist=besu,localhost \
  --logging=INFO
