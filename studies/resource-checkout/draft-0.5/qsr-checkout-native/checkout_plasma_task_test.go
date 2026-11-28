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
	"github.com/zenon-network/go-zenon/rpc/api"
	"github.com/zenon-network/go-zenon/rpc/api/embedded"
	"github.com/zenon-network/go-zenon/vm/constants"
	"github.com/zenon-network/go-zenon/vm/embedded/definition"
	"github.com/zenon-network/go-zenon/zenon/mock"
)

func checkoutTaskBalance(t *testing.T, z mock.MockZenon, address types.Address, token types.ZenonTokenStandard) *big.Int {
	t.Helper()
	value, err := z.Chain().GetFrontierMomentumStore().GetAccountStore(address).GetBalance(token)
	if err != nil {
		t.Fatalf("read committed balance: %v", err)
	}
	if value == nil {
		return new(big.Int)
	}
	return value
}

func checkoutCaptureBuyerTask(t *testing.T, z mock.MockZenon, ledger *api.LedgerApi, aliases *checkoutAliases,
	incoming *nom.AccountBlock, fuseID string) map[string]any {
	t.Helper()
	buyer := aliases.beneficiary
	credited := func() *big.Int { return checkoutTaskBalance(t, z, buyer, types.ZnnTokenStandard) }
	if credited().Sign() != 0 || checkoutTaskBalance(t, z, buyer, types.QsrTokenStandard).Sign() != 0 {
		t.Fatal("the buyer must have zero credited ZNN and spendable QSR before the receive")
	}
	commit := z.InsertReceiveBlock(incoming.Header(), nil, nil, mock.SkipVmChanges)
	pending, err := ledger.GetFrontierAccountBlock(buyer)
	if err != nil || pending == nil || pending.Hash != commit.Hash || pending.ConfirmationDetail != nil || credited().Sign() != 0 {
		t.Fatalf("observe the pending buyer receive and its unchanged committed balance: %v", err)
	}
	view := func(block *api.AccountBlock) map[string]any {
		anchor := z.Chain().GetFrontierMomentumStore().Identifier()
		return map[string]any{
			"anchor":  map[string]any{"chainId": checkoutFixtureChain, "anchorId": aliases.hash(anchor.Hash), "height": anchor.Height},
			"send":    aliases.view(anchor, checkoutConfirmedBlock(t, ledger, incoming.Hash)),
			"receive": aliases.view(anchor, block), "creditedZnnAtoms": credited().String(),
			"fusedPlasma": block.FusedPlasma, "workDifficulty": block.Difficulty,
		}
	}
	pendingView := view(pending)
	z.InsertNewMomentum()
	confirmed := checkoutConfirmedBlock(t, ledger, commit.Hash)
	paired := confirmed.PairedAccountBlock
	if confirmed.BlockType != nom.BlockTypeUserReceive || confirmed.Address != buyer || confirmed.FromBlockHash != incoming.Hash ||
		paired == nil || paired.Hash != incoming.Hash || paired.ToAddress != buyer || paired.TokenStandard != types.ZnnTokenStandard ||
		paired.Amount.Cmp(big.NewInt(g.Zexp)) != 0 || credited().Cmp(big.NewInt(g.Zexp)) != 0 ||
		confirmed.FusedPlasma != 21_000 || confirmed.Difficulty != 0 ||
		!bytes.Equal(confirmed.PublicKey, g.User6.Public) || !ed25519.Verify(g.User6.Public, confirmed.Hash.Bytes(), confirmed.Signature) {
		t.Fatal("the buyer must sign and confirm the exact ZNN receive using the original allocation")
	}
	if checkoutTaskBalance(t, z, buyer, types.QsrTokenStandard).Sign() != 0 {
		t.Fatal("the buyer's spendable QSR changed during the receive")
	}
	return map[string]any{
		"fuseId": fuseID, "incomingId": aliases.hash(incoming.Hash), "pending": pendingView, "confirmed": view(confirmed),
	}
}

func TestCheckoutBeneficiaryReceive(t *testing.T) {
	const basePlasma = 21_000
	const deviceDifficulty = 31_500_000
	provider, sender, buyer := g.User1.Address, g.User3.Address, g.User6.Address
	var matchedSend types.Hash
	for _, route := range []string{"no_plasma_or_work", "device_work", "provider_fuse"} {
		t.Run(route, func(t *testing.T) {
			z := mock.NewMockZenonWithCustomEpochDuration(t, time.Hour)
			defer z.StopPanic()
			ledger, plasma := api.NewLedgerApi(z), embedded.NewPlasmaApi(z)
			momentumHeight := func() uint64 { return z.Chain().GetFrontierMomentumStore().Identifier().Height }
			receiveQuote := func(available, difficulty uint64) *embedded.GetRequiredResult {
				t.Helper()
				quote, err := plasma.GetRequiredPoWForAccountBlock(embedded.GetRequiredParam{SelfAddr: buyer, BlockType: nom.BlockTypeUserReceive})
				if err != nil || quote == nil {
					t.Fatalf("quote the buyer's intended receive: %v", err)
				}
				if quote.AvailablePlasma != available || quote.BasePlasma != basePlasma ||
					quote.RequiredFusedPlasma != basePlasma || quote.RequiredDifficulty != difficulty {
					t.Fatalf("unexpected receive quote %+v, want %d available and difficulty %d", quote, available, difficulty)
				}
				return quote
			}

			providerBefore := new(big.Int).Set(checkoutTaskBalance(t, z, provider, types.QsrTokenStandard))
			transfer := z.InsertSendBlock(&nom.AccountBlock{
				Address: sender, ToAddress: buyer, TokenStandard: types.ZnnTokenStandard, Amount: big.NewInt(g.Zexp),
			}, nil, mock.SkipVmChanges)
			if matchedSend.IsZero() {
				matchedSend = transfer.Hash
			} else if matchedSend != transfer.Hash {
				t.Fatal("the routes must start with the same original send")
			}
			z.InsertNewMomentum()
			if checkoutConfirmedBlock(t, ledger, transfer.Hash).ConfirmationDetail.MomentumHeight != 2 {
				t.Fatal("the incoming send must confirm at the matched height")
			}

			var fuse *nom.AccountBlock
			if route == "provider_fuse" {
				fuse = z.InsertSendBlock(&nom.AccountBlock{
					Address: provider, ToAddress: types.PlasmaContract, TokenStandard: types.QsrTokenStandard,
					Amount: big.NewInt(10 * g.Zexp), Data: definition.ABIPlasma.PackMethodPanic(definition.FuseMethodName, buyer),
				}, nil, mock.SkipVmChanges)
			}
			z.InsertNewMomentum()
			if fuse != nil {
				receiveQuote(0, deviceDifficulty)
				if z.InsertReceiveBlock(transfer.Header(), nil, constants.ErrNotEnoughPlasma, mock.SkipVmChanges) != nil {
					t.Fatal("no-work receive succeeded while the Fuse result was pending")
				}
			}
			z.InsertNewMomentum()

			checkpoint := momentumHeight()
			dynamicPlasma, err := z.Chain().GetFrontierCacheStore().IsSporkActive(types.DynamicPlasmaSpork)
			if checkpoint != 4 || err != nil || dynamicPlasma {
				t.Fatalf("expected the matched legacy-plasma checkpoint at height 4: %v", err)
			}
			buyerStore := z.Chain().GetFrontierAccountStore(buyer)
			if !buyerStore.Identifier().IsZero() || checkoutTaskBalance(t, z, buyer, types.QsrTokenStandard).Sign() != 0 ||
				checkoutTaskBalance(t, z, buyer, types.ZnnTokenStandard).Sign() != 0 {
				t.Fatal("buyer must start with an empty account chain and zero committed QSR and ZNN")
			}

			available, difficulty, providerDebit := uint64(0), uint64(deviceDifficulty), int64(0)
			if fuse != nil {
				result := checkoutContractResult(t, ledger, fuse.Hash, 1)
				entry := checkoutOwnerEntry(t, plasma, provider, fuse.Hash)
				if result.ConfirmationDetail.MomentumHeight != checkpoint || entry == nil || entry.IsRevocable ||
					entry.Beneficiary != buyer || entry.QsrAmount.Cmp(big.NewInt(10*g.Zexp)) != 0 {
					t.Fatal("the original Fuse must be confirmed and allocated to the buyer at the matched checkpoint")
				}
				available, difficulty, providerDebit = basePlasma, 0, 10*g.Zexp
			}
			debit := new(big.Int).Sub(providerBefore, checkoutTaskBalance(t, z, provider, types.QsrTokenStandard))
			if debit.Cmp(big.NewInt(providerDebit)) != 0 {
				t.Fatalf("provider QSR debit is %s atoms, want %d", debit, providerDebit)
			}
			quote := receiveQuote(available, difficulty)

			template := &nom.AccountBlock{}
			var expectedError error
			switch route {
			case "no_plasma_or_work":
				expectedError = constants.ErrNotEnoughPlasma
			case "device_work":
				template.Difficulty = quote.RequiredDifficulty
				// The pinned dp_test.go nonce binds to this synthetic address and its zero predecessor.
				if err := template.Nonce.UnmarshalText([]byte("6fa3063406240b1c")); err != nil {
					t.Fatalf("load the device work control vector: %v", err)
				}
			case "provider_fuse":
				template.FusedPlasma = quote.RequiredFusedPlasma
			}
			fusedPlasma, workDifficulty := template.FusedPlasma, template.Difficulty
			receive := z.InsertReceiveBlock(transfer.Header(), template, expectedError, mock.SkipVmChanges)
			if checkoutTaskBalance(t, z, buyer, types.ZnnTokenStandard).Sign() != 0 {
				t.Fatal("the buyer must stay uncredited before receive confirmation")
			}
			z.InsertNewMomentum()

			outcome := "insufficient-plasma"
			var receiveHeight uint64
			credited := checkoutTaskBalance(t, z, buyer, types.ZnnTokenStandard)
			if expectedError != nil {
				if receive != nil || !z.Chain().GetFrontierAccountStore(buyer).Identifier().IsZero() || credited.Sign() != 0 {
					t.Fatal("the refused receive altered the buyer's account chain or balance")
				}
			} else {
				confirmed := checkoutConfirmedBlock(t, ledger, receive.Hash)
				send := confirmed.PairedAccountBlock
				receiveHeight = confirmed.ConfirmationDetail.MomentumHeight
				if confirmed.BlockType != nom.BlockTypeUserReceive || confirmed.Address != buyer ||
					confirmed.FromBlockHash != transfer.Hash || send == nil || send.Hash != transfer.Hash ||
					send.TokenStandard != types.ZnnTokenStandard || credited.Cmp(big.NewInt(g.Zexp)) != 0 ||
					confirmed.FusedPlasma != fusedPlasma || confirmed.Difficulty != workDifficulty ||
					confirmed.BasePlasma != basePlasma || confirmed.TotalPlasma != basePlasma || receiveHeight != checkpoint+1 {
					t.Fatal("the confirmed receive must credit the original send using the selected plasma source")
				}
				if !bytes.Equal(confirmed.PublicKey, g.User6.Public) || !ed25519.Verify(g.User6.Public, confirmed.Hash.Bytes(), confirmed.Signature) {
					t.Fatal("the buyer's key must sign the receive")
				}
				outcome = "confirmed"
			}
			buyerQsr := checkoutTaskBalance(t, z, buyer, types.QsrTokenStandard)
			if buyerQsr.Sign() != 0 {
				t.Fatal("the buyer's QSR balance changed during the receive")
			}
			observation, err := json.Marshal(map[string]any{
				"route": route, "quoteHeight": checkpoint, "outcome": outcome, "receiveHeight": receiveHeight,
				"receiveBasePlasma": quote.BasePlasma, "availablePlasma": quote.AvailablePlasma, "quotedWorkDifficulty": quote.RequiredDifficulty,
				"fusedPlasma": fusedPlasma, "workDifficulty": workDifficulty, "providerQsrDebitedAtoms": debit.String(),
				"buyerQsrAtoms": buyerQsr.String(), "creditedZnnAtoms": credited.String(),
			})
			if err != nil {
				t.Fatalf("encode task comparison: %v", err)
			}
			t.Logf("Checkout beneficiary evidence %s", observation)
		})
	}
}
