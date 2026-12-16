export type PayloadKey = string | SequencerKey;

export interface SequencerKey {
  poolAddress: string;
  sequencerPublicKey: string;
}

interface LinkData {
  payloadKey: PayloadKey;
  href: string;
  title: string;
}

export const allLinkData: LinkData[] = [
  {
    payloadKey: {
        poolAddress: "3b1885eec759c22c878e12c84fac33b3b9d153e4",
        sequencerPublicKey: "p2pk64mGSmsRAuodTdyNMJdSC6SmtWHF3gXH1WmmpPY8hyTqYFfd4Bg"
      },
    href: 'https://forum.tezosagora.org/t/tezos-bakers-the-second-etherlink-governance-vote-is-here-it-s-time-to-vote-for-the-sequencer-upgrade/6818',
    title: 'Tezos bakers, the second Etherlink governance vote is here — it’s time to vote for the Sequencer Upgrade',
  },
  {
    payloadKey: '0008105ea6fb0e4331d7bbc93f0e8843ae91eeb235741054cb2b345ac2d19b9ec9',
    href: 'https://medium.com/@etherlink/announcing-dionysus-the-next-etherlink-upgrade-proposal-4601c6920709',
    title: 'Announcing Dionysus: The Next Etherlink Upgrade Proposal',
  },
  {
    payloadKey: '00224058a50dbf4c0b5f6d5e4ee672cd63d0911959b335e587b4112a7eea7b2323',
    href: 'https://medium.com/@etherlink/announcing-calypso-the-next-etherlink-upgrade-proposal-dbe92c576da9',
    title: 'Announcing Calypso: The Next Etherlink Upgrade Proposal',
  },
  {
    payloadKey: '00fda6968ec17ed11dee02dc91d15606e6f02c8d7e00d8baeaee24fc0188898261',
    href: 'https://medium.com/etherlink/announcing-bifr%C3%B6st-a-2nd-upgrade-proposal-for-etherlink-mainnet-ef1a7cf9715f',
    title: 'Announcing Bifröst: a 2nd upgrade proposal for Etherlink Mainnet',
  },
  {
    payloadKey: '0001010d789e7cccc25c785cf73a658574ed0995ef36b8416a46ab0ddc6b058b39',
    href: 'https://forum.tezosagora.org/t/tezos-bakers-it-s-time-to-vote-for-etherlink-4-1-dionysus-revision-1/6810',
    title: 'Tezos bakers, it’s time to vote for Etherlink 4.1 (Dionysus Revision 1)!',
  },
  {
    payloadKey: '00fea18ffecd0563f942b8b4c67911302754d7e505b5b5672ff03cb927b79ba830',
    href: 'https://medium.com/@etherlink/announcing-ebisu-a-5th-upgrade-proposal-for-etherlink-mainnet-4dfdd1c8819e',
    title: 'Announcing Ebisu: A 5th Upgrade proposal for Etherlink Mainnet',
  },
  {
    payloadKey: '0079e0f348b608ce486c9e5e1fdf84b650019922bf3383b562522c2c8f60a098da',
    href: 'https://medium.com/@etherlink/announcing-farfadet-a-6th-upgrade-proposal-for-etherlink-mainnet-6bc59793962d',
    title: 'Announcing Farfadet: A 6th Upgrade proposal for Etherlink Mainnet',
  },
  {
    payloadKey: '0056aea7f98b2bc4d18edb450b2f098f6e95e5356f30a1fac2b50080f3e482bad1',
    href: 'https://medium.com/@etherlink/announcing-etherlink-6-1-a-bugfix-proposal-for-fa-token-deposits-2cc08ffd6fad',
    title: 'Announcing Etherlink 6.1: a bugfix proposal for FA token deposits',
  },
  {
    payloadKey: '007a6ac98660fa68cab09abfb3a59be93ccf4a5d47aeb44a00ffb0a3babdba448a',
    href: 'https://medium.com/@etherlink/announcing-ganesha-a-7th-upgrade-proposal-for-etherlink-mainnet-ae0a3af93aba',
    title: 'Announcing Ganesha: A 7th Upgrade Proposal for Etherlink Mainnet',
  },
  {
    payloadKey: '008c903318dfc0016de771f981069498f7774f3c35ffcc3f2dce63f5a3b6d03df6',
    href: 'https://forum.tezosagora.org/t/etherlink-7-0-ganesha-resubmission-via-fast-governance-on-wednesday-august-19th/7159',
    title: 'Etherlink 7.0 (Ganesha) — resubmission via Fast governance on Wednesday, August 19th',
  },
  {
    payloadKey: '00db5a8b279b9915f7ffef420347b5d9667ac4e73a9c766b7ef71513f748f52c67',
    href: 'https://forum.tezosagora.org/t/announcing-etherlink-7-1-a-security-upgrade-proposal/7166',
    title: 'Announcing Etherlink 7.1: A Security Upgrade Proposal',
  },
  {
    payloadKey: '00e65e70dcbb99681c8a75eb1425b24ae8114a2f79f665ed8ecba905ab5285f595',
    href: 'https://forum.tezosagora.org/t/etherlink-7-3-undisclosed-security-upgrade-via-fast-governance-on-tuesday-november-10th/7226',
    title: 'Etherlink 7.3 — undisclosed security upgrade via Fast governance on Tuesday, November 10th',
  },
  {
    payloadKey: '0098890c787a228c5c170059915e99af5d991e9d37505148f3ddf1e66186ec84eb',
    href: 'https://forum.tezosagora.org/t/announcing-etherlink-8-0-horus-a-new-etherlink-kernel-upgrade-proposal/7241',
    title: 'Announcing Etherlink 8.0 (Horus): a new Etherlink kernel upgrade proposal',
  },
  {
    payloadKey: '00313685b93215b8d7a82d938b5b06a50f2e5d5bcd66f681036a28e81f9946aec0',
    href: 'https://forum.tezosagora.org/t/etherlink-8-1-undisclosed-security-upgrade-via-fast-governance-on-wednesday-december-16th/7298',
    title: 'Etherlink 8.1 — undisclosed security upgrade via Fast governance on Wednesday, December 16th',
  },
];
