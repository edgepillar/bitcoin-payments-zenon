package checkoutfixture

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"math/big"
	"testing"
	"time"

	g "github.com/zenon-network/go-zenon/chain/genesis/mock"
	"github.com/zenon-network/go-zenon/chain/nom"
	"github.com/zenon-network/go-zenon/common/types"
	"github.com/zenon-network/go-zenon/dp"
	"github.com/zenon-network/go-zenon/rpc/api"
	"github.com/zenon-network/go-zenon/rpc/api/embedded"
	"github.com/zenon-network/go-zenon/vm/constants"
	"github.com/zenon-network/go-zenon/vm/embedded/definition"
	"github.com/zenon-network/go-zenon/zenon/mock"
)

func checkoutActivateDynamicPlasma(t *testing.T, z mock.MockZenon, ledger *api.LedgerApi) {
	t.Helper()
	creation := z.InsertSendBlock(&nom.AccountBlock{
		Address: g.Spork.Address, ToAddress: types.SporkContract,
		Data: definition.ABISpork.PackMethodPanic(definition.SporkCreateMethodName, "dynamic-plasma", "Checkout fixture"),
	}, nil, mock.SkipVmChanges)
	z.InsertNewMomentum()
	z.InsertNewMomentum()
	if checkoutConfirmedBlock(t, ledger, creation.Hash).PairedAccountBlock == nil {
		t.Fatal("confirm the fixture's spork creation")
	}
	previousID := types.DynamicPlasmaSpork.SporkId
	previousRegistration, wasRegistered := types.ImplementedSporksMap[creation.Hash]
	t.Cleanup(func() {
		types.DynamicPlasmaSpork.SporkId = previousID
		if wasRegistered {
			types.ImplementedSporksMap[creation.Hash] = previousRegistration
		} else {
			delete(types.ImplementedSporksMap, creation.Hash)
		}
	})
	types.DynamicPlasmaSpork.SporkId = creation.Hash
	types.ImplementedSporksMap[creation.Hash] = true

	activation := z.InsertSendBlock(&nom.AccountBlock{
		Address: g.Spork.Address, ToAddress: types.SporkContract,
		Data: definition.ABISpork.PackMethodPanic(definition.SporkActivateMethodName, creation.Hash),
	}, nil, mock.SkipVmChanges)
	z.InsertNewMomentum()
	z.InsertNewMomentum()
	activated := checkoutConfirmedBlock(t, ledger, activation.Hash).PairedAccountBlock
	storage := z.Chain().GetFrontierMomentumStore().GetAccountStore(types.SporkContract).Storage()
	spork := definition.GetSporkInfoById(storage, creation.Hash)
	if activated == nil || activated.ConfirmationDetail == nil || spork == nil || !spork.Activated ||
		spork.EnforcementHeight != activated.MomentumAcknowledged.Height+constants.SporkMinHeightDelay {
		t.Fatal("read the activated spork and enforcement height from the committed fixture")
	}
	z.InsertMomentumsTo(spork.EnforcementHeight + 1)
	store := z.Chain().GetFrontierMomentumStore()
	active, err := store.IsSporkActive(types.DynamicPlasmaSpork)
	if err != nil || !active {
		t.Fatalf("Dynamic Plasma must be active in the committed fixture: %v", err)
	}
}

func TestCheckoutDynamicPlasmaQuote(t *testing.T) {
	const base = 21_000
	const loadBlocks = 100
	const target = 1_050_000
	pressure := []struct {
		price, charge uint64
	}{
		{price: 1_050, charge: 22_050},
		{price: 1_102, charge: 23_142},
	}
	provider, sender, buyer := g.User1.Address, g.User3.Address, g.User6.Address
	var matchedSend types.Hash
	for _, lot := range []struct {
		name          string
		qsr           int64
		loadMomentums int
		cooledPrice   uint64
	}{
		{name: "ten_qsr_cached_quote", qsr: 10, loadMomentums: 1, cooledPrice: dp.MinResourcePrice},
		{name: "eleven_qsr_repriced", qsr: 11, loadMomentums: 1},
		{name: "eleven_qsr_second_rise", qsr: 11, loadMomentums: 2, cooledPrice: 1_046},
		{name: "twelve_qsr_second_rise", qsr: 12, loadMomentums: 2},
	} {
		t.Run(lot.name, func(t *testing.T) {
			z := mock.NewMockZenonWithCustomEpochDuration(t, time.Hour)
			defer z.StopPanic()
			ledger, plasma := api.NewLedgerApi(z), embedded.NewPlasmaApi(z)
			checkoutActivateDynamicPlasma(t, z, ledger)
			frontier := func() *nom.Momentum {
				t.Helper()
				head, err := z.Chain().GetFrontierMomentumStore().GetFrontierMomentum()
				if err != nil || head == nil || head.Version != nom.DynamicPlasmaMomentumVersion {
					t.Fatalf("read the fixture's v2 pricing context: %v", err)
				}
				return head
			}
			quote := func() *embedded.GetRequiredResult {
				t.Helper()
				q, err := plasma.GetRequiredPoWForAccountBlock(embedded.GetRequiredParam{SelfAddr: buyer, BlockType: nom.BlockTypeUserReceive})
				if err != nil || q == nil || q.BasePlasma != base {
					t.Fatalf("quote the buyer's v2 receive: %v", err)
				}
				return q
			}
			funded := func() *big.Int { return checkoutTaskBalance(t, z, buyer, types.ZnnTokenStandard) }
			providerBefore := new(big.Int).Set(checkoutTaskBalance(t, z, provider, types.QsrTokenStandard))
			incoming := z.InsertSendBlock(&nom.AccountBlock{
				Address: sender, ToAddress: buyer, TokenStandard: types.ZnnTokenStandard, Amount: big.NewInt(g.Zexp),
			}, nil, mock.SkipVmChanges)
			if matchedSend.IsZero() {
				matchedSend = incoming.Hash
			} else if matchedSend != incoming.Hash {
				t.Fatal("each sizing case must use the same pending transfer")
			}
			fuseCall := func(qsr int64) *nom.AccountBlock {
				return &nom.AccountBlock{
					Address: provider, ToAddress: types.PlasmaContract, TokenStandard: types.QsrTokenStandard,
					Amount: big.NewInt(qsr * g.Zexp), Data: definition.ABIPlasma.PackMethodPanic(definition.FuseMethodName, buyer),
				}
			}
			fuse := z.InsertSendBlock(fuseCall(lot.qsr), nil, mock.SkipVmChanges)
			z.InsertNewMomentum()
			z.InsertNewMomentum()
			checkoutConfirmedBlock(t, ledger, incoming.Hash)
			checkoutContractResult(t, ledger, fuse.Hash, 1)
			entry := checkoutOwnerEntry(t, plasma, provider, fuse.Hash)
			if entry == nil || entry.Beneficiary != buyer || entry.QsrAmount.Cmp(big.NewInt(lot.qsr*g.Zexp)) != 0 {
				t.Fatal("the original provider lot must match the buyer and quoted QSR amount")
			}
			beforeHead, before := frontier(), quote()
			available := uint64(lot.qsr) * constants.PlasmaPerFusionUnit
			if beforeHead.NextFusionPrice != dp.MinResourcePrice || beforeHead.NextWorkPrice != dp.MinResourcePrice ||
				before.AvailablePlasma != available || before.RequiredFusedPlasma != base || before.RequiredDifficulty != 0 {
				t.Fatal("the buyer must start with a usable floor-priced fused-only quote")
			}
			config, err := z.Chain().GetFrontierMomentumStore().GetPlasmaVariables()
			if err != nil || config.FusedPlasmaTarget != target {
				t.Fatalf("expected the pinned default fusion target: %v", err)
			}

			hotHead, fresh := beforeHead, before
			priorHead, prior := hotHead, fresh
			for _, expected := range pressure[:lot.loadMomentums] {
				priorHead, prior = hotHead, fresh
				for range loadBlocks {
					z.InsertSendBlock(&nom.AccountBlock{
						Address: g.User4.Address, ToAddress: g.User5.Address, FusedPlasma: prior.RequiredFusedPlasma,
					}, nil, mock.SkipVmChanges)
				}
				z.InsertNewMomentum()
				hotHead, fresh = frontier(), quote()
				if hotHead.Height != priorHead.Height+1 || len(hotHead.Content) != loadBlocks ||
					hotHead.NextFusionPrice != expected.price || hotHead.NextWorkPrice != dp.MinResourcePrice ||
					fresh.RequiredFusedPlasma != expected.charge || fresh.AvailablePlasma != available {
					t.Fatalf("each fused workload must raise the price while leaving the original lot available: %+v", fresh)
				}
			}
			if funded().Sign() != 0 || checkoutTaskBalance(t, z, buyer, types.QsrTokenStandard).Sign() != 0 {
				t.Fatal("the task must start uncredited and the buyer must have zero spendable QSR")
			}

			charge := fresh.RequiredFusedPlasma
			if lot.cooledPrice > 0 {
				if fresh.RequiredDifficulty == 0 || fresh.AvailablePlasma >= charge || prior.RequiredDifficulty != 0 {
					t.Fatal("the prior fused-only quote must be affordable and the refreshed quote must have a shortfall")
				}
				z.InsertReceiveBlock(incoming.Header(), &nom.AccountBlock{FusedPlasma: charge}, constants.ErrNotEnoughPlasma, mock.SkipVmChanges)
				if lot.qsr == 10 {
					if fresh.RequiredDifficulty != 1_500_000 {
						t.Fatal("the single-rise ten-QSR case must retain the expected proof difficulty")
					}
					z.InsertSendBlock(fuseCall(1), constants.ErrInvalidTokenOrAmount, mock.SkipVmChanges)
				}
				charge = prior.RequiredFusedPlasma
			} else if fresh.RequiredDifficulty != 0 || fresh.AvailablePlasma < charge {
				t.Fatal("the larger initial lot must cover the refreshed fused-only quote")
			}
			receive := z.InsertReceiveBlock(incoming.Header(), &nom.AccountBlock{FusedPlasma: charge}, nil, mock.SkipVmChanges)
			z.InsertNewMomentum()
			successor := frontier()
			if lot.cooledPrice > 0 {
				committed, err := ledger.GetAccountBlockByHash(receive.Hash)
				pending, pendingErr := ledger.GetFrontierAccountBlock(buyer)
				if err != nil || committed != nil || pendingErr != nil || pending == nil || pending.Hash != receive.Hash ||
					pending.ConfirmationDetail != nil || funded().Sign() != 0 || len(successor.Content) != 0 ||
					successor.NextFusionPrice != lot.cooledPrice {
					t.Fatalf("the cached-price receive must stay pending through the empty successor: %v, %v", err, pendingErr)
				}
				z.InsertNewMomentum()
			}
			confirmed := checkoutConfirmedBlock(t, ledger, receive.Hash)
			confirmHeight := confirmed.ConfirmationDetail.MomentumHeight
			wantHeight := successor.Height
			if lot.cooledPrice > 0 {
				wantHeight++
			}
			if confirmHeight != wantHeight || confirmed.BlockType != nom.BlockTypeUserReceive || confirmed.Address != buyer ||
				confirmed.FromBlockHash != incoming.Hash || confirmed.FusedPlasma != charge || confirmed.Difficulty != 0 ||
				funded().Cmp(big.NewInt(g.Zexp)) != 0 || !bytes.Equal(confirmed.PublicKey, g.User6.Public) ||
				!ed25519.Verify(g.User6.Public, confirmed.Hash.Bytes(), confirmed.Signature) {
				t.Fatal("confirm the exact no-work receive under the observed momentum price")
			}
			debit := new(big.Int).Sub(providerBefore, checkoutTaskBalance(t, z, provider, types.QsrTokenStandard))
			if debit.Cmp(big.NewInt(lot.qsr*g.Zexp)) != 0 || checkoutTaskBalance(t, z, buyer, types.QsrTokenStandard).Sign() != 0 {
				t.Fatal("the original lot must remain the sole QSR debit")
			}
			observation, err := json.Marshal(map[string]any{
				"case": lot.name, "lotQsr": lot.qsr, "priceBefore": beforeHead.NextFusionPrice, "priceAfter": hotHead.NextFusionPrice,
				"pressureBlocks": len(hotHead.Content), "fusedBaseLoad": loadBlocks * base, "fusedBaseTarget": config.FusedPlasmaTarget,
				"loadMomentums": lot.loadMomentums, "pricePrior": priorHead.NextFusionPrice, "quotePrior": prior.RequiredFusedPlasma,
				"priorHeight": priorHead.Height, "hotHeight": hotHead.Height,
				"quoteBefore": before.RequiredFusedPlasma, "quoteAfter": fresh.RequiredFusedPlasma, "availableAfter": fresh.AvailablePlasma,
				"quotedWorkDifficultyAfter": fresh.RequiredDifficulty, "chargedFusedPlasma": confirmed.FusedPlasma,
				"nextMomentumHeight": successor.Height, "confirmationHeight": confirmHeight,
				"priceAtSuccessor": successor.NextFusionPrice, "creditedZnnAtoms": funded().String(),
			})
			if err != nil {
				t.Fatalf("encode v2 quote evidence: %v", err)
			}
			t.Logf("Checkout dynamic quote evidence %s", observation)
		})
	}
}
