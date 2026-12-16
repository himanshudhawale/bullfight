import React, { useCallback, useState } from 'react';
import { View, Text, Pressable, Image, ScrollView, StyleSheet, Modal, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../../navigation/AppNavigator';
import { useAuthStore } from '../../stores/authStore';
import { api } from '../../services/api';
import { getVipConfig, VipLevel } from '../../../../shared/types';
import GradientButton from '../../components/GradientButton';

type Leader = Awaited<ReturnType<typeof api.getLeaderboard>>[number];
const shortcuts = [
  { title: 'Free rewards', description: 'Claim your daily chips', icon: 'gift', route: 'Store' },
  { title: 'Private rooms', description: 'Play with your friends', icon: 'lock', route: 'PrivateRooms' },
  { title: 'Missions', description: 'Complete challenges', icon: 'check-square', route: 'Missions' },
  { title: 'Lucky spin', description: 'Try your daily spin', icon: 'refresh-cw', route: 'LuckySpin' },
] as const;

export default function LobbyScreen() {
  const nav = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const { user, loadUser } = useAuthStore();
  const [dialog, setDialog] = useState<'leaders' | null>(null);
  const [leaders, setLeaders] = useState<Leader[]>([]);
  const [leaderError, setLeaderError] = useState('');
  const [loading, setLoading] = useState(false);
  useFocusEffect(useCallback(() => { void loadUser(); }, [loadUser]));
  const openLeaders = async () => {
    setDialog('leaders'); setLoading(true); setLeaderError('');
    try { setLeaders(await api.getLeaderboard()); }
    catch { setLeaderError('Unable to load rankings. Check your connection and try again.'); }
    finally { setLoading(false); }
  };
  return (
    <SafeAreaView style={s.root} edges={['top', 'left', 'right', 'bottom']}>
      <ScrollView contentContainerStyle={s.content}>
        <View style={s.header}>
          <Pressable accessibilityRole="button" onPress={() => nav.navigate('Profile')} style={s.profile}>
            <View style={s.avatar}><Feather name="user" size={23} color="#E0C279" /></View>
            <View style={{ flex: 1 }}>
              <Text style={s.name} numberOfLines={1}>{user?.displayName ?? 'Player'}</Text>
              <Text style={s.muted}>{getVipConfig((user?.vipLevel ?? 0) as VipLevel).name}</Text>
            </View>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel="Settings"
            style={s.iconButton} onPress={() => nav.navigate('Settings')}>
            <Feather name="settings" size={23} color="#E8EDF5" />
          </Pressable>
        </View>
        <View style={s.balance}>
          <View><Text style={s.muted}>Your chips</Text>
            <Text style={s.chips}>{(user?.chips ?? 0).toLocaleString()}</Text></View>
          <Text style={s.freeLabel}>Free to play{'\n'}No purchases</Text>
        </View>
        <Text style={s.title}>Choose your game</Text>
        <View style={s.hero}>
          <View style={s.heroArt}>
            <Image source={require('../../../assets/game/bullfight_hero.png')}
              style={s.heroImage} resizeMode="contain" accessibilityLabel="Bullfight card game" />
          </View>
          <View style={s.heroContent}>
            <Text style={s.body}>Pick a side. Follow the cards. Play with virtual chips.</Text>
            <GradientButton title="Play Bullfight" onPress={() => nav.navigate('Game', { tier: 'bullfight' })} />
          </View>
        </View>
        <View style={s.grid}>
          <Pressable accessibilityRole="button" style={s.card} onPress={() => nav.navigate('PokerTableSelect')}>
            <Feather name="layers" size={25} color="#94B7D7" />
            <Text style={s.cardTitle}>Texas Hold'em</Text><Text style={s.muted}>Find a cash table</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={s.card} onPress={() => nav.navigate('Tournaments', {})}>
            <Feather name="award" size={25} color="#E0C279" />
            <Text style={s.cardTitle}>Tournaments</Text><Text style={s.muted}>Sit &amp; Go</Text>
          </Pressable>
        </View>
        <Text style={s.title}>Make the most of your chips</Text>
        <View style={s.grid}>
          {shortcuts.map(item => (
            <Pressable key={item.route} accessibilityRole="button" style={s.shortcut}
              onPress={() => item.route === 'PrivateRooms' ? nav.navigate('PrivateRooms', {}) : nav.navigate(item.route)}>
              <Feather name={item.icon} size={22} color="#D8BF83" />
              <View style={{ flex: 1 }}><Text style={s.cardTitle}>{item.title}</Text>
                <Text style={s.muted}>{item.description}</Text></View>
            </Pressable>
          ))}
        </View>
        <Pressable accessibilityRole="button" onPress={() => { void openLeaders(); }} style={s.ranking}>
          <Feather name="bar-chart-2" size={22} color="#A3BDCF" />
          <Text style={s.cardTitle}>Weekly leaderboard</Text>
          <Feather name="chevron-right" size={20} color="#A3BDCF" />
        </Pressable>
        <View style={s.footer}>
          {([['Friends', 'users'], ['Clubs', 'home'], ['Inbox', 'mail'], ['Profile', 'user']] as const).map(([route, icon]) => (
            <Pressable key={route} accessibilityRole="button" style={s.navItem} onPress={() => nav.navigate(route)}>
              <Feather name={icon} size={22} color="#C6CEDC" /><Text style={s.muted}>{route}</Text>
            </Pressable>
          ))}
        </View>
      </ScrollView>
      <Modal visible={dialog !== null} transparent animationType="fade" onRequestClose={() => setDialog(null)}>
        <View style={s.backdrop}>
          <View style={s.dialog}>
            <View style={s.header}><Text style={s.title}>Weekly leaderboard</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Close" style={s.iconButton} onPress={() => setDialog(null)}>
                <Feather name="x" size={24} color="#E8EDF5" /></Pressable></View>
            <ScrollView>
              {loading ? <ActivityIndicator color="#E0C279" /> :
                leaderError ? <><Text style={s.body}>{leaderError}</Text><GradientButton title="Retry" onPress={() => { void openLeaders(); }} /></> :
                  leaders.length ? leaders.map((leader, index) => (
                    <View key={leader.userId} style={s.leader}>
                      <Text style={s.body}>{index + 1}. {leader.displayName}</Text>
                      <Text style={s.cardTitle}>{leader.netChips.toLocaleString()} chips</Text>
                    </View>
                  )) : <Text style={s.body}>No results yet. Play a round to get started.</Text>}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0E1521' },
  content: { width: '100%', maxWidth: 720, alignSelf: 'center', padding: 20, gap: 18, paddingBottom: 28 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  profile: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 48 },
  avatar: { width: 46, height: 46, borderRadius: 23, backgroundColor: '#263044', alignItems: 'center', justifyContent: 'center' },
  name: { color: '#F1F4F9', fontSize: 17, fontWeight: '700' },
  muted: { color: '#A8B5C9', fontSize: 13, lineHeight: 20 },
  iconButton: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  balance: { backgroundColor: '#1C2637', borderRadius: 16, padding: 18, flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  chips: { color: '#ECD49B', fontSize: 26, fontWeight: '700', marginTop: 4 },
  freeLabel: { color: '#B3CBBE', fontSize: 13, lineHeight: 22, textAlign: 'right', alignSelf: 'center' },
  title: { color: '#F1F4F9', fontSize: 18, fontWeight: '700', flexShrink: 1 },
  hero: { borderRadius: 18, backgroundColor: '#1A2434', overflow: 'hidden', borderWidth: 1, borderColor: '#344153' },
  heroArt: { width: '100%', aspectRatio: 1.5 },
  heroImage: { width: '100%', height: '100%' },
  heroContent: { padding: 16, gap: 14 },
  body: { color: '#C4CEDD', fontSize: 14, lineHeight: 22 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  card: { flexGrow: 1, flexBasis: '44%', minWidth: 140, padding: 18, gap: 9, backgroundColor: '#1A2434', borderRadius: 14 },
  cardTitle: { color: '#EEF2F8', fontSize: 15, fontWeight: '600', lineHeight: 22 },
  shortcut: { flexGrow: 1, flexBasis: '44%', minWidth: 140, flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12,
    backgroundColor: '#182231', borderRadius: 12, minHeight: 76 },
  ranking: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: 16,
    backgroundColor: '#1A2434', borderRadius: 12, minHeight: 56 },
  footer: { flexDirection: 'row', justifyContent: 'space-around', borderTopWidth: 1, borderTopColor: '#344153', paddingTop: 14 },
  navItem: { alignItems: 'center', justifyContent: 'center', gap: 6, minWidth: 55, minHeight: 56 },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.75)', alignItems: 'center', justifyContent: 'center', padding: 20 },
  dialog: { width: '100%', maxWidth: 480, maxHeight: '85%', padding: 20, borderRadius: 18, backgroundColor: '#1A2434', gap: 16 },
  tier: { paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: '#344153', gap: 12 },
  leader: { paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: '#344153', gap: 4 },
});
