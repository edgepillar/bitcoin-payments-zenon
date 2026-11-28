package checkoutfixture

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math/big"
	"testing"
	"time"

	g "github.com/zenon-network/go-zenon/chain/genesis/mock"
	"github.com/zenon-network/go-zenon/chain/nom"
	"github.com/zenon-network/go-zenon/common/types"
	"github.com/zenon-network/go-zenon/rpc/api"
	"github.com/zenon-network/go-zenon/rpc/api/embedded"
	"github.com/zenon-network/go-zenon/vm/constants"
	"github.com/zenon-network/go-zenon/vm/embedded/definition"
	"github.com/zenon-network/go-zenon/zenon/mock"
)

const checkoutFixtureChain = "fixture-zenon-chain"

type checkoutAliases struct {
	scope       string
	hashes      map[types.Hash]string
	owner       types.Address
	beneficiary types.Address
}

func (a *checkoutAliases) hash(hash types.Hash) string {
	if hash.IsZero() {
		return ""
	}
	if alias, ok := a.hashes[hash]; ok {
		return alias
	}
	alias := fmt.Sprintf("fixture-%s-hash-%d", a.scope, len(a.hashes)+1)
	a.hashes[hash] = alias
	return alias
}

func (a *checkoutAliases) address(address types.Address) string {
	switch address {
	case a.owner:
		return "fixture-provider"
	case a.beneficiary:
		return "fixture-native-beneficiary"
	case types.PlasmaContract:
		return "fixture-plasma-contract"
	default:
		return "fixture-other-account"
	}
}

func checkoutToken(token types.ZenonTokenStandard) string {
	switch token {
	case types.QsrTokenStandard:
		return "fixture-qsr"
	case types.ZnnTokenStandard:
		return "fixture-znn"
	default:
		return "fixture-other-token"
	}
}

func (a *checkoutAliases) accountBlock(block *nom.AccountBlock) map[string]any {
	amount := ""
	if block.Amount != nil {
		amount = block.Amount.String()
	}
	children := make([]map[string]any, 0, len(block.DescendantBlocks))
	for _, child := range block.DescendantBlocks {
		children = append(children, a.accountBlock(child))
	}
	out := map[string]any{
		"hash": a.hash(block.Hash), "previousHash": a.hash(block.PreviousHash), "blockType": block.BlockType,
		"address": a.address(block.Address), "toAddress": a.address(block.ToAddress), "fromBlockHash": a.hash(block.FromBlockHash),
		"amount": amount, "tokenStandard": checkoutToken(block.TokenStandard),
		"momentumAcknowledged": map[string]any{
			"hash": a.hash(block.MomentumAcknowledged.Hash), "height": block.MomentumAcknowledged.Height,
		},
		"descendantBlocks": children,
	}
	if block.BlockType == nom.BlockTypeContractReceive && len(block.Data) == 8 {
		out["data"] = block.Data
	}
	return out
}

func (a *checkoutAliases) ledgerBlock(block *api.AccountBlock, includePair bool) map[string]any {
	out := a.accountBlock(&block.AccountBlock)
	if detail := block.ConfirmationDetail; detail != nil {
		out["confirmationDetail"] = map[string]any{
			"numConfirmations": detail.NumConfirmations, "momentumHeight": detail.MomentumHeight,
			"momentumHash": a.hash(detail.MomentumHash),
		}
	}
	if paired := block.PairedAccountBlock; includePair && paired != nil {
		out["pairedAccountBlock"] = a.ledgerBlock(paired, false)
	}
	return out
}

func (a *checkoutAliases) view(anchor types.HashHeight, block *api.AccountBlock) map[string]any {
	return map[string]any{
		"chainId": checkoutFixtureChain, "anchorId": a.hash(anchor.Hash), "height": anchor.Height,
		"block": a.ledgerBlock(block, true),
	}
}

func (a *checkoutAliases) fusion(height uint64, entry *embedded.FusionEntry) map[string]any {
	id := a.hash(entry.Id)
	return map[string]any{
		"chainId": checkoutFixtureChain, "height": height,
		"contract": map[string]any{"method": "Fuse", "state": "applied", "fuseId": id},
		"entry": map[string]any{
			"id": id, "owner": a.address(a.owner), "beneficiary": a.address(entry.Beneficiary),
			"allocationUnits": new(big.Int).Quo(entry.QsrAmount, big.NewInt(g.Zexp)).Int64(),
			"eligibleHeight":  entry.ExpirationHeight,
		},
	}
}

func (a *checkoutAliases) capture(anchor types.HashHeight, call, receive *api.AccountBlock, held, actual *big.Int) map[string]any {
	out := map[string]any{
		"anchor":       map[string]any{"chainId": checkoutFixtureChain, "anchorId": a.hash(anchor.Hash), "height": anchor.Height},
		"cancellation": a.view(anchor, call),
	}
	if receive != nil {
		out["receive"] = a.view(anchor, receive)
		available := new(big.Int).Sub(actual, held)
		state := "unavailable"
		if receive.ConfirmationDetail != nil && available.Sign() > 0 {
			state = "spendable"
		}
		out["stock"] = map[string]any{
			"chainId": checkoutFixtureChain, "anchorId": a.hash(anchor.Hash), "height": anchor.Height,
			"owner": a.address(receive.Address), "token": checkoutToken(types.QsrTokenStandard),
			"receiveId": a.hash(receive.Hash), "state": state, "availableAtoms": available.String(),
		}
	}
	return out
}

func checkoutConfirmedBlock(t *testing.T, ledger *api.LedgerApi, hash types.Hash) *api.AccountBlock {
	t.Helper()
	block, err := ledger.GetAccountBlockByHash(hash)
	if err != nil || block == nil || block.ConfirmationDetail == nil {
		t.Fatalf("load confirmed ledger block: %v", err)
	}
	return block
}

func checkoutContractResult(t *testing.T, ledger *api.LedgerApi, hash types.Hash, status uint64) *api.AccountBlock {
	t.Helper()
	paired := checkoutConfirmedBlock(t, ledger, hash).PairedAccountBlock
	if paired == nil || paired.ConfirmationDetail == nil ||
		paired.BlockType != nom.BlockTypeContractReceive || paired.Address != types.PlasmaContract ||
		paired.FromBlockHash != hash || len(paired.Data) != 8 || binary.BigEndian.Uint64(paired.Data) != status {
		t.Fatalf("contract receive did not match the call and status %d", status)
	}
	return paired
}

func checkoutOwnerEntry(t *testing.T, plasma *embedded.PlasmaApi, owner types.Address, id types.Hash) *embedded.FusionEntry {
	t.Helper()
	list, err := plasma.GetEntriesByAddress(owner, 0, 10)
	if err != nil || list == nil || list.Count > len(list.Fusions) {
		t.Fatalf("load the fixture's complete owner entry list: %v", err)
	}
	for _, entry := range list.Fusions {
		if entry.Id == id {
			return entry
		}
	}
	return nil
}

// TestCheckoutQSRReturn uses the node VM and stores with synthetic genesis accounts.
func TestCheckoutQSRReturn(t *testing.T) {
	for _, scenario := range []struct {
		name      string
		scope     string
		shortened bool
		early     bool
	}{
		{name: "one_momentum_early", scope: "early", shortened: true, early: true},
		{name: "at_eligibility_and_confirmed_credit", scope: "eligible", shortened: true},
		{name: "at_default_expiry_and_confirmed_credit", scope: "default"},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			if scenario.shortened {
				priorExpiry := constants.FuseExpiration
				t.Cleanup(func() { constants.FuseExpiration = priorExpiry })
				constants.FuseExpiration = 8
			} else if constants.FuseExpiration != 3600 {
				t.Fatalf("pinned default expiry is %d momentums, want 3600", constants.FuseExpiration)
			}
			expiry := constants.FuseExpiration

			z := mock.NewMockZenonWithCustomEpochDuration(t, time.Hour)
			defer z.StopPanic()
			ledger := api.NewLedgerApi(z)
			plasma := embedded.NewPlasmaApi(z)
			owner, beneficiary := g.User1.Address, g.User2.Address
			var incoming *nom.AccountBlock
			if !scenario.shortened {
				beneficiary = g.User6.Address
				incoming = z.InsertSendBlock(&nom.AccountBlock{
					Address: g.User3.Address, ToAddress: beneficiary, TokenStandard: types.ZnnTokenStandard,
					Amount: big.NewInt(g.Zexp),
				}, nil, mock.SkipVmChanges)
			}
			aliases := checkoutAliases{scope: scenario.scope, hashes: make(map[types.Hash]string), owner: owner, beneficiary: beneficiary}
			principal := big.NewInt(10 * g.Zexp)
			balance := func() *big.Int {
				t.Helper()
				value, err := z.Chain().GetFrontierMomentumStore().GetAccountStore(owner).GetBalance(types.QsrTokenStandard)
				if err != nil || value == nil {
					t.Fatalf("load committed owner balance: %v", err)
				}
				return value
			}
			initial := new(big.Int).Set(balance())
			held := new(big.Int).Sub(initial, principal)
			expectBalance := func(want *big.Int) {
				t.Helper()
				if got := balance(); got.Cmp(want) != 0 {
					t.Fatalf("committed QSR balance %s, want %s", got, want)
				}
			}
			fuse := z.InsertSendBlock(&nom.AccountBlock{
				Address: owner, ToAddress: types.PlasmaContract, TokenStandard: types.QsrTokenStandard,
				Amount: new(big.Int).Set(principal),
				Data:   definition.ABIPlasma.PackMethodPanic(definition.FuseMethodName, beneficiary),
			}, nil, mock.SkipVmChanges)
			expectBalance(initial)
			z.InsertNewMomentum()
			debitHeight := checkoutConfirmedBlock(t, ledger, fuse.Hash).ConfirmationDetail.MomentumHeight
			if debitHeight != z.Chain().GetFrontierMomentumStore().Identifier().Height {
				t.Fatal("the Fuse debit did not confirm at the observed balance transition")
			}
			expectBalance(held)
			z.InsertNewMomentum()
			fuseResult := checkoutContractResult(t, ledger, fuse.Hash, 1)
			fuseExecutionHeight := fuseResult.MomentumAcknowledged.Height
			eligibility := fuseExecutionHeight + expiry
			expectBalance(held)

			entry := checkoutOwnerEntry(t, plasma, owner, fuse.Hash)
			if entry == nil || entry.Beneficiary != beneficiary || entry.QsrAmount.Cmp(principal) != 0 ||
				entry.ExpirationHeight != eligibility {
				t.Fatal("the owner entry did not match the original Fuse and its execution context")
			}
			fuseID := aliases.hash(entry.Id)
			transcript := map[string]any{
				"version": 1, "scenario": scenario.scope,
				"timing": map[string]uint64{
					"expiryMomentums": expiry, "debitHeight": debitHeight,
					"fuseExecutionHeight": fuseExecutionHeight, "fuseConfirmationHeight": fuseResult.ConfirmationDetail.MomentumHeight,
				},
				"fusion": aliases.fusion(z.Chain().GetFrontierMomentumStore().Identifier().Height, entry),
			}
			if incoming != nil {
				transcript["buyerTask"] = checkoutCaptureBuyerTask(t, z, ledger, &aliases, incoming, fuseID)
				expectBalance(held)
			}
			captures := make(map[string]any)
			transcript["captures"] = captures
			emit := func() {
				t.Helper()
				data, err := json.Marshal(transcript)
				if err != nil {
					t.Fatalf("encode checkout ledger fixture: %v", err)
				}
				t.Logf("Checkout ledger evidence %s", data)
			}

			cancelHeight, status := eligibility, uint64(1)
			if scenario.early {
				cancelHeight--
				status = 2
			}
			z.InsertMomentumsTo(cancelHeight - 1)
			expectBalance(held)
			if remaining := checkoutOwnerEntry(t, plasma, owner, fuse.Hash); remaining == nil || remaining.IsRevocable {
				t.Fatal("the owner entry must remain locked before eligibility")
			}
			cancel := z.InsertSendBlock(&nom.AccountBlock{
				Address: owner, ToAddress: types.PlasmaContract,
				Data: definition.ABIPlasma.PackMethodPanic(definition.CancelFuseMethodName, fuse.Hash),
			}, nil, mock.SkipVmChanges)
			z.InsertNewMomentum()
			if incoming != nil {
				store := z.Chain().GetFrontierMomentumStore()
				height := store.Identifier().Height
				revocable, err := definition.GetFusionInfo(store.GetAccountStore(types.PlasmaContract).Storage(), owner, fuse.Hash)
				if err != nil || revocable == nil || revocable.Owner != owner || revocable.Id != fuse.Hash ||
					revocable.Beneficiary != beneficiary || revocable.Amount.Cmp(principal) != 0 ||
					revocable.ExpirationHeight != eligibility || height != eligibility {
					t.Fatalf("read the original revocable fusion from committed state at the cancellation height: %v", err)
				}
				transcript["eligibleFusion"] = aliases.fusion(height, entry)
				transcript["eligibleFusionView"] = "committed"
				t.Logf("Eligibility height %d committed entry present, pool entry visible %t", height,
					checkoutOwnerEntry(t, plasma, owner, fuse.Hash) != nil)
			}
			z.InsertNewMomentum()
			result := checkoutContractResult(t, ledger, cancel.Hash, status)
			call := checkoutConfirmedBlock(t, ledger, cancel.Hash)
			var target types.Hash
			if err := definition.ABIPlasma.UnpackMethod(&target, definition.CancelFuseMethodName, call.Data); err != nil || target != fuse.Hash {
				t.Fatalf("the committed CancelFuse call did not target the original entry: %v", err)
			}
			if incoming != nil {
				transcript["cancelledFuseId"] = aliases.hash(target)
			}
			if result.MomentumAcknowledged.Height != cancelHeight || result.ConfirmationDetail.MomentumHeight != cancelHeight+1 {
				t.Fatal("the CancelFuse execution and confirmation heights diverged from the mock schedule")
			}
			expectBalance(held)
			capture := func(receive *api.AccountBlock) map[string]any {
				anchor := z.Chain().GetFrontierMomentumStore().Identifier()
				return aliases.capture(anchor, checkoutConfirmedBlock(t, ledger, cancel.Hash), receive, held, balance())
			}

			if scenario.early {
				if len(result.DescendantBlocks) != 0 || checkoutOwnerEntry(t, plasma, owner, fuse.Hash) == nil {
					t.Fatal("early cancellation moved the locked lot")
				}
				t.Logf("Early execution at %d confirmed at eligibility %d with no refund", cancelHeight, eligibility)
				captures["early"] = capture(nil)
				emit()
				return
			}
			if len(result.DescendantBlocks) != 1 || checkoutOwnerEntry(t, plasma, owner, fuse.Hash) != nil {
				t.Fatal("eligible cancellation must remove the entry and emit one refund")
			}
			refund := result.DescendantBlocks[0]
			if refund.BlockType != nom.BlockTypeContractSend || refund.Address != types.PlasmaContract ||
				refund.ToAddress != owner || refund.TokenStandard != types.QsrTokenStandard || refund.Amount.Cmp(principal) != 0 {
				t.Fatal("the descendant did not return the original QSR principal to its owner")
			}
			captures["refund"] = capture(nil)
			credit := z.InsertReceiveBlock(refund.Header(), nil, nil, mock.SkipVmChanges)
			if block, err := ledger.GetAccountBlockByHash(credit.Hash); err != nil || block != nil {
				t.Fatalf("the pending user receive appeared in the committed ledger: %v", err)
			}
			expectBalance(held)
			pending, err := ledger.GetFrontierAccountBlock(owner)
			if err != nil || pending == nil || pending.Hash != credit.Hash || pending.ConfirmationDetail != nil {
				t.Fatalf("load the unconfirmed owner receive from the account frontier: %v", err)
			}
			captures["pending"] = capture(pending)
			z.InsertNewMomentum()
			creditResult := checkoutConfirmedBlock(t, ledger, credit.Hash)
			if creditResult.BlockType != nom.BlockTypeUserReceive || creditResult.Address != owner ||
				creditResult.FromBlockHash != refund.Hash || creditResult.PairedAccountBlock == nil ||
				creditResult.PairedAccountBlock.Hash != refund.Hash || creditResult.PairedAccountBlock.Amount.Cmp(principal) != 0 {
				t.Fatal("the confirmed user receive did not pair with the original refund")
			}
			expectBalance(initial)
			receiveHeight := creditResult.ConfirmationDetail.MomentumHeight
			if receiveHeight != cancelHeight+2 {
				t.Fatal("the refund did not become spendable at the observed receive confirmation")
			}
			t.Logf("Eligible execution at %d emitted %s QSR atoms, credited at receive confirmation %d after debit at %d (%d momentums)",
				cancelHeight, principal, receiveHeight, debitHeight, receiveHeight-debitHeight)
			captures["confirmed"] = capture(creditResult)
			emit()
		})
	}
}
