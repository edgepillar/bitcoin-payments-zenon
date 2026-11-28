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

type providerPlasmaView struct {
	ChainID         string `json:"chainId"`
	Owner           string `json:"owner"`
	AnchorID        string `json:"anchorId"`
	Height          uint64 `json:"height"`
	FrontierID      string `json:"frontierId"`
	FrontierHeight  uint64 `json:"frontierHeight"`
	MomentumVersion uint64 `json:"momentumVersion"`
	NextFusionPrice uint64 `json:"nextFusionPrice"`
	AvailablePlasma uint64 `json:"availablePlasma"`
	RequiredPlasma  uint64 `json:"requiredPlasma"`
	BasePlasma      uint64 `json:"basePlasma"`
	WorkDifficulty  uint64 `json:"workDifficulty"`
}

type providerPlasmaOperation struct {
	Operation          string             `json:"operation"`
	Before             providerPlasmaView `json:"before"`
	Exhausted          providerPlasmaView `json:"exhausted"`
	Resumed            providerPlasmaView `json:"resumed"`
	RejectedAtBoundary bool               `json:"rejectedAtBoundary"`
	BlockID            string             `json:"blockId"`
	PredecessorID      string             `json:"predecessorId"`
	SignedPlasma       uint64             `json:"signedPlasma"`
	SignedWork         uint64             `json:"signedWork"`
	SignedAndConfirmed bool               `json:"signedAndConfirmed"`
	ConfirmationHeight uint64             `json:"confirmationHeight"`
}

func TestCheckoutProviderNativePlasma(t *testing.T) {
	z := mock.NewMockZenonWithCustomEpochDuration(t, time.Hour)
	defer z.StopPanic()
	ledger, plasma := api.NewLedgerApi(z), embedded.NewPlasmaApi(z)
	checkoutActivateDynamicPlasma(t, z, ledger)

	funder, provider, beneficiary := g.User1.Address, g.User6.Address, g.User2.Address
	aliases := checkoutAliases{
		scope: "provider-native", hashes: make(map[types.Hash]string), owner: provider, beneficiary: beneficiary,
	}
	thisBalance := func() *big.Int {
		return checkoutTaskBalance(t, z, provider, types.QsrTokenStandard)
	}
	current := func() *nom.Momentum {
		t.Helper()
		head, err := z.Chain().GetFrontierMomentumStore().GetFrontierMomentum()
		if err != nil || head == nil || head.Version != nom.DynamicPlasmaMomentumVersion {
			t.Fatalf("read the fixture's dynamic Plasma frontier: %v", err)
		}
		return head
	}
	fuseData := func(address types.Address) []byte {
		return definition.ABIPlasma.PackMethodPanic(definition.FuseMethodName, address)
	}
	const bootstrapQsr = 100
	z.InsertSendBlock(&nom.AccountBlock{
		Address: funder, ToAddress: types.PlasmaContract, TokenStandard: types.QsrTokenStandard,
		Amount: big.NewInt(bootstrapQsr * g.Zexp), Data: fuseData(provider),
	}, nil, mock.SkipVmChanges)
	bootstrap := z.InsertSendBlock(&nom.AccountBlock{
		Address: funder, ToAddress: provider, TokenStandard: types.QsrTokenStandard, Amount: big.NewInt(bootstrapQsr * g.Zexp),
	}, nil, mock.SkipVmChanges)
	z.InsertNewMomentum()
	z.InsertNewMomentum()
	z.InsertReceiveBlock(bootstrap.Header(), nil, nil, mock.SkipVmChanges)
	z.InsertNewMomentum()
	initial := new(big.Int).Set(thisBalance())
	if initial.Cmp(big.NewInt(bootstrapQsr*g.Zexp)) != 0 {
		t.Fatal("the provider must start with a separate spendable QSR lot")
	}

	makeHot := func() {
		t.Helper()
		for tries := 0; current().NextFusionPrice != dp.MinResourcePrice && tries < 5; tries++ {
			z.InsertNewMomentum()
		}
		if current().NextFusionPrice != dp.MinResourcePrice {
			t.Fatal("the empty mock workload must reach the floor price")
		}
		for _, target := range []uint64{1_050, 1_102} {
			price := current().NextFusionPrice
			for range 100 {
				z.InsertSendBlock(&nom.AccountBlock{
					Address: g.User4.Address, ToAddress: g.User5.Address, FusedPlasma: 21_000 * price / 1_000,
				}, nil, mock.SkipVmChanges)
			}
			z.InsertNewMomentum()
			if head := current(); len(head.Content) != 100 || head.NextFusionPrice != target {
				t.Fatalf("expected 100 fused blocks and a next price of %d", target)
			}
		}
	}
	readQuote := func(input embedded.GetRequiredParam) providerPlasmaView {
		t.Helper()
		head := current()
		block, err := ledger.GetFrontierAccountBlock(provider)
		if err != nil || block == nil {
			t.Fatalf("read the original provider account frontier: %v", err)
		}
		view, err := plasma.GetRequiredPoWForAccountBlock(input)
		if err != nil || view == nil {
			t.Fatalf("read the provider's exact fused-only quote: %v", err)
		}
		return providerPlasmaView{
			ChainID: checkoutFixtureChain, Owner: aliases.address(provider),
			AnchorID: aliases.hash(head.Hash), Height: head.Height,
			FrontierID: aliases.hash(block.Hash), FrontierHeight: block.Height,
			MomentumVersion: uint64(head.Version), NextFusionPrice: head.NextFusionPrice,
			AvailablePlasma: view.AvailablePlasma, RequiredPlasma: view.RequiredFusedPlasma,
			BasePlasma: view.BasePlasma, WorkDifficulty: view.RequiredDifficulty,
		}
	}
	opEvidence := []providerPlasmaOperation{}
	exercise := func(operation string, request embedded.GetRequiredParam, base, charge uint64,
		submit func(uint64, error) *nom.AccountBlock) *api.AccountBlock {
		t.Helper()
		makeHot()
		before := readQuote(request)
		if before.BasePlasma != base || before.RequiredPlasma != charge || before.NextFusionPrice != 1_102 ||
			before.WorkDifficulty != 0 || before.AvailablePlasma != bootstrapQsr*constants.PlasmaPerFusionUnit {
			t.Fatalf("unexpected covered provider quote for %s: %+v", operation, before)
		}
		committedQsr := new(big.Int).Set(thisBalance())
		pad := z.InsertSendBlock(&nom.AccountBlock{
			Address: provider, ToAddress: g.User3.Address, FusedPlasma: before.AvailablePlasma - (charge - 1),
		}, nil, mock.SkipVmChanges)
		low := readQuote(request)
		if low.AnchorID != before.AnchorID || low.FrontierID != aliases.hash(pad.Hash) ||
			low.AvailablePlasma != charge-1 || low.RequiredPlasma != charge || low.WorkDifficulty == 0 {
			t.Fatalf("the pending send must leave one unit less than the charge for %s: %+v", operation, low)
		}
		if blocked := submit(charge, constants.ErrNotEnoughPlasma); blocked != nil {
			t.Fatalf("the uncovered %s produced a native transaction", operation)
		}
		if readQuote(request) != low || thisBalance().Cmp(committedQsr) != 0 {
			t.Fatalf("an uncovered %s changed the frontier, quote or balance", operation)
		}

		z.InsertNewMomentum()
		checkoutConfirmedBlock(t, ledger, pad.Hash)
		makeHot()
		restored := readQuote(request)
		if restored.AvailablePlasma != before.AvailablePlasma || restored.RequiredPlasma != charge ||
			restored.WorkDifficulty != 0 || restored.FrontierID != low.FrontierID || restored.Height <= low.Height {
			t.Fatalf("the same provider must regain its covered %s quote: %+v", operation, restored)
		}
		accepted := submit(charge, nil)
		if accepted == nil || aliases.hash(accepted.PreviousHash) != restored.FrontierID ||
			accepted.Height != restored.FrontierHeight+1 || accepted.BasePlasma != base ||
			accepted.FusedPlasma != charge || accepted.Difficulty != 0 ||
			!bytes.Equal(accepted.PublicKey, g.User6.Public) ||
			!ed25519.Verify(g.User6.Public, accepted.Hash.Bytes(), accepted.Signature) {
			t.Fatalf("verify the exact signed %s and its provider account predecessor", operation)
		}
		if pending, err := ledger.GetAccountBlockByHash(accepted.Hash); err != nil || pending != nil ||
			thisBalance().Cmp(committedQsr) != 0 {
			t.Fatalf("the pending %s changed committed stock: %v", operation, err)
		}
		z.InsertNewMomentum()
		confirmed := checkoutConfirmedBlock(t, ledger, accepted.Hash)
		if confirmed.Hash != accepted.Hash || confirmed.ConfirmationDetail.MomentumHeight != restored.Height+1 ||
			confirmed.BasePlasma != base || confirmed.FusedPlasma != charge ||
			!ed25519.Verify(g.User6.Public, confirmed.Hash.Bytes(), confirmed.Signature) {
			t.Fatalf("confirm the original signed %s at its covered price", operation)
		}
		opEvidence = append(opEvidence, providerPlasmaOperation{
			Operation: operation, Before: before, Exhausted: low, Resumed: restored, RejectedAtBoundary: true,
			BlockID: aliases.hash(confirmed.Hash), PredecessorID: aliases.hash(confirmed.PreviousHash),
			SignedPlasma: confirmed.FusedPlasma, SignedWork: confirmed.Difficulty, SignedAndConfirmed: true,
			ConfirmationHeight: confirmed.ConfirmationDetail.MomentumHeight,
		})
		return confirmed
	}

	const lotQsr = 10
	principal := big.NewInt(lotQsr * g.Zexp)
	spendableAfterDebit := new(big.Int).Sub(initial, principal)
	plasmaAddress := types.PlasmaContract
	fuseRequest := embedded.GetRequiredParam{
		SelfAddr: provider, ToAddr: &plasmaAddress, BlockType: nom.BlockTypeUserSend, Data: fuseData(beneficiary),
	}
	fused := exercise("Fuse", fuseRequest, 52_500, 57_855, func(charge uint64, expected error) *nom.AccountBlock {
		return z.InsertSendBlock(&nom.AccountBlock{
			Address: provider, ToAddress: plasmaAddress, TokenStandard: types.QsrTokenStandard,
			Amount: new(big.Int).Set(principal), Data: fuseRequest.Data, FusedPlasma: charge,
		}, expected, mock.SkipVmChanges)
	})
	if thisBalance().Cmp(spendableAfterDebit) != 0 {
		t.Fatal("the original Fuse must debit exactly the customer's QSR lot")
	}
	z.InsertNewMomentum()
	fuseResult := checkoutContractResult(t, ledger, fused.Hash, 1)
	entry := checkoutOwnerEntry(t, plasma, provider, fused.Hash)
	if entry == nil || entry.Beneficiary != beneficiary || entry.QsrAmount.Cmp(principal) != 0 ||
		entry.ExpirationHeight != fuseResult.MomentumAcknowledged.Height+3_600 {
		t.Fatal("the committed Fuse must bind the original lot and compiled eligibility interval")
	}
	z.InsertMomentumsTo(entry.ExpirationHeight)

	cancelRequest := embedded.GetRequiredParam{
		SelfAddr: provider, ToAddr: &plasmaAddress, BlockType: nom.BlockTypeUserSend,
		Data: definition.ABIPlasma.PackMethodPanic(definition.CancelFuseMethodName, fused.Hash),
	}
	cancelled := exercise("CancelFuse", cancelRequest, 73_500, 80_997, func(charge uint64, expected error) *nom.AccountBlock {
		return z.InsertSendBlock(&nom.AccountBlock{
			Address: provider, ToAddress: plasmaAddress, Data: cancelRequest.Data, FusedPlasma: charge,
		}, expected, mock.SkipVmChanges)
	})
	var original types.Hash
	if err := definition.ABIPlasma.UnpackMethod(&original, definition.CancelFuseMethodName, cancelled.Data); err != nil ||
		original != fused.Hash {
		t.Fatalf("decode the original Fuse from the signed cancellation: %v", err)
	}
	z.InsertNewMomentum()
	cancelResult := checkoutContractResult(t, ledger, cancelled.Hash, 1)
	if cancelResult.MomentumAcknowledged.Height < entry.ExpirationHeight || len(cancelResult.DescendantBlocks) != 1 ||
		thisBalance().Cmp(spendableAfterDebit) != 0 {
		t.Fatal("the eligible cancellation must pay one refund while the provider remains debited")
	}
	refund := cancelResult.DescendantBlocks[0]
	if refund.ToAddress != provider || refund.TokenStandard != types.QsrTokenStandard || refund.Amount.Cmp(principal) != 0 {
		t.Fatal("the committed refund must credit the original provider and amount")
	}
	receiveRequest := embedded.GetRequiredParam{SelfAddr: provider, BlockType: nom.BlockTypeUserReceive}
	received := exercise("Receive", receiveRequest, 21_000, 23_142, func(charge uint64, expected error) *nom.AccountBlock {
		return z.InsertReceiveBlock(refund.Header(), &nom.AccountBlock{FusedPlasma: charge}, expected, mock.SkipVmChanges)
	})
	if received.FromBlockHash != refund.Hash || thisBalance().Cmp(initial) != 0 {
		t.Fatal("only confirmation of the matching receive restores the original spendable QSR")
	}
	body, err := json.Marshal(map[string]any{
		"version": 1, "scenario": "provider-native-plasma", "operations": opEvidence,
		"lotQsr": lotQsr, "fuseId": aliases.hash(fused.Hash), "cancelId": aliases.hash(cancelled.Hash),
		"returnId": aliases.hash(refund.Hash), "receiveId": aliases.hash(received.Hash),
		"eligibility": entry.ExpirationHeight, "cancelExecution": cancelResult.MomentumAcknowledged.Height,
		"debitHeight": fused.ConfirmationDetail.MomentumHeight, "spendableHeight": received.ConfirmationDetail.MomentumHeight,
		"initialQsrAtoms": initial.String(), "afterDebitQsrAtoms": spendableAfterDebit.String(),
		"restoredQsrAtoms": thisBalance().String(),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("Checkout native provider evidence %s", body)
}
