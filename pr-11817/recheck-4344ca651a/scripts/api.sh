#!/bin/bash
# Usage: api.sh <who:a|b|c|e|sa> <METHOD> <path> [json-body]   -> prints "HTTP <code> retry-after=<v> time=<s>" and the body
# Cookie jars live in a private dir; login once with: api.sh login <who>
P=/Users/kris/.cezar/tmp/agent/2d91b27498c8d236/ed98f40f-8704-40cf-8f13-9704459a824f/priv
source $P/secrets.env
B=http://localhost:5093
if [ "$1" = login ]; then
  case $2 in a) E=admin@qa.local; PW=$OM_INIT_ADMIN_PASSWORD;; sa) E=superadmin@qa.local; PW=$OM_INIT_SUPERADMIN_PASSWORD;; *) E=admin$2@qa.local; PW=$QA_TENANT_PASSWORD;; esac
  curl -s -c $P/cj-$2.txt -o /dev/null -w "login $2 HTTP %{http_code}\n" -X POST $B/api/auth/login -F email=$E -F password="$PW"
  case $2 in a|sa) SL=acme-corp;; *) SL=tenant-$2;; esac
  ORG=$(docker exec qaed98-pg psql -U qa -d kms3d -Atc "select id from organizations where slug='$SL'")
  printf "localhost\tFALSE\t/\tFALSE\t0\tom_selected_org\t%s\n" $ORG >> $P/cj-$2.txt; exit 0
fi
WHO=$1; M=$2; PATHQ=$3; BODY=$4
H=$(mktemp); O=$(mktemp)
if [ -n "$BODY" ]; then
  T=$(curl -s -b $P/cj-$WHO.txt -D $H -o $O -w '%{http_code} %{time_total}' -X $M "$B$PATHQ" -H 'content-type: application/json' --data "$BODY")
else
  T=$(curl -s -b $P/cj-$WHO.txt -D $H -o $O -w '%{http_code} %{time_total}' -X $M "$B$PATHQ")
fi
RA=$(grep -i '^retry-after:' $H | tr -d '\r' | cut -d' ' -f2)
echo "HTTP ${T% *} retry-after=${RA:-none} time=${T#* }s  [$M $PATHQ as $WHO at $(date -u +%T)]"
cat $O; echo
rm -f $H $O
