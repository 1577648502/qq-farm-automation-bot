/**
 * Proto 加载与消息类型管理
 */

const protobuf = require('protobufjs');
const { getResourcePath } = require('../config/runtime-paths');
const { log } = require('./utils');

// Proto 根对象与所有消息类型
let root = null;
const types = {};

async function loadProto() {
    log('系统', '正在加载 Protobuf 定义...');
    root = new protobuf.Root();
    await root.load([
        getResourcePath('proto', 'game.proto'),
        getResourcePath('proto', 'userpb.proto'),
        getResourcePath('proto', 'plantpb.proto'),
        getResourcePath('proto', 'corepb.proto'),
        getResourcePath('proto', 'homesteadpb.proto'),
        getResourcePath('proto', 'shoppb.proto'),
        getResourcePath('proto', 'friendpb.proto'),
        getResourcePath('proto', 'visitpb.proto'),
        getResourcePath('proto', 'dogpb.proto'),
        getResourcePath('proto', 'notifypb.proto'),
        getResourcePath('proto', 'taskpb.proto'),
        getResourcePath('proto', 'itempb.proto'),
        getResourcePath('proto', 'emailpb.proto'),
        getResourcePath('proto', 'mallpb.proto'),
        getResourcePath('proto', 'iaapb.proto'),
        getResourcePath('proto', 'redpacketpb.proto'),
        getResourcePath('proto', 'qqvippb.proto'),
        getResourcePath('proto', 'sharepb.proto'),
        getResourcePath('proto', 'illustratedpb.proto'),
        getResourcePath('proto', 'collectionpb.proto'),
        getResourcePath('proto', 'interactpb.proto'),
        getResourcePath('proto', 'activitypb.proto'),
        getResourcePath('proto', 'seasonpb.proto'),
        getResourcePath('proto', 'mysteryshoppb.proto'),
        getResourcePath('proto', 'solartermspb.proto'),
        getResourcePath('proto', 'weatherpb.proto'),
        getResourcePath('proto', 'charitypb.proto'),
        getResourcePath('proto', 'animalpb.proto'),
    ], { keepCase: true });

    // 网关
    types.GateMessage = root.lookupType('gatepb.Message');
    types.GateMeta = root.lookupType('gatepb.Meta');
    types.EventMessage = root.lookupType('gatepb.EventMessage');

    // 牧场(animalpb)
    types.RanchInfo = root.lookupType('gamepb.animalpb.RanchInfo');
    types.AnimalInfo = root.lookupType('gamepb.animalpb.AnimalInfo');
    types.GetRanchDetailRequest = root.lookupType('gamepb.animalpb.GetRanchDetailRequest');
    types.GetRanchDetailReply = root.lookupType('gamepb.animalpb.GetRanchDetailReply');
    types.FeedAnimalRequest = root.lookupType('gamepb.animalpb.FeedAnimalRequest');
    types.FeedAnimalReply = root.lookupType('gamepb.animalpb.FeedAnimalReply');
    types.TriggerProduceRequest = root.lookupType('gamepb.animalpb.TriggerProduceRequest');
    types.TriggerProduceReply = root.lookupType('gamepb.animalpb.TriggerProduceReply');
    types.HarvestRanchRequest = root.lookupType('gamepb.animalpb.HarvestRanchRequest');
    types.HarvestRanchReply = root.lookupType('gamepb.animalpb.HarvestRanchReply');
    types.GetRanchOpTimesRequest = root.lookupType('gamepb.animalpb.GetRanchOpTimesRequest');
    types.GetRanchOpTimesReply = root.lookupType('gamepb.animalpb.GetRanchOpTimesReply');
    types.CleanAllRanchRequest = root.lookupType('gamepb.animalpb.CleanAllRanchRequest');
    types.CleanAllRanchReply = root.lookupType('gamepb.animalpb.CleanAllRanchReply');
    types.StealProduceRequest = root.lookupType('gamepb.animalpb.StealProduceRequest');
    types.StealProduceReply = root.lookupType('gamepb.animalpb.StealProduceReply');
    // 栏舍动物操作(2026-11-17)
    types.PlaceAnimalRequest = root.lookupType('gamepb.animalpb.PlaceAnimalRequest');
    types.PlaceAnimalReply = root.lookupType('gamepb.animalpb.PlaceAnimalReply');
    types.CollectProduceRequest = root.lookupType('gamepb.animalpb.CollectProduceRequest');
    types.CollectProduceReply = root.lookupType('gamepb.animalpb.CollectProduceReply');
    types.HarvestAnimalRequest = root.lookupType('gamepb.animalpb.HarvestAnimalRequest');
    types.HarvestAnimalReply = root.lookupType('gamepb.animalpb.HarvestAnimalReply');
    types.DonateAnimalRequest = root.lookupType('gamepb.animalpb.DonateAnimalRequest');
    types.DonateAnimalReply = root.lookupType('gamepb.animalpb.DonateAnimalReply');
    types.CleanRanchRequest = root.lookupType('gamepb.animalpb.CleanRanchRequest');
    types.CleanRanchReply = root.lookupType('gamepb.animalpb.CleanRanchReply');
    // 好友牧场: 照顾(StrokeAnimal) / 使坏(PutHazard) —— 2026-11-20 抓包定案
    types.StrokeAnimalRequest = root.lookupType('gamepb.animalpb.StrokeAnimalRequest');
    types.StrokeAnimalReply = root.lookupType('gamepb.animalpb.StrokeAnimalReply');
    types.PutHazardRequest = root.lookupType('gamepb.animalpb.PutHazardRequest');
    types.PutHazardReply = root.lookupType('gamepb.animalpb.PutHazardReply');

    // 牧场建筑/地块(2026-11-17)
    types.GetBuildingListRequest = root.lookupType('gamepb.homesteadpb.GetBuildingListRequest');
    types.GetBuildingListReply = root.lookupType('gamepb.homesteadpb.GetBuildingListReply');
    types.BuildingItemInfo = root.lookupType('gamepb.homesteadpb.BuildingItemInfo');
    types.UpgradeBuildingRequest = root.lookupType('gamepb.homesteadpb.UpgradeBuildingRequest');
    types.UpgradeBuildingReply = root.lookupType('gamepb.homesteadpb.UpgradeBuildingReply');
    types.CompleteBuildingUpgradeRequest = root.lookupType('gamepb.homesteadpb.CompleteBuildingUpgradeRequest');
    types.CompleteBuildingUpgradeReply = root.lookupType('gamepb.homesteadpb.CompleteBuildingUpgradeReply');
    types.SpeedUpBuildingUpgradeRequest = root.lookupType('gamepb.homesteadpb.SpeedUpBuildingUpgradeRequest');
    types.SpeedUpBuildingUpgradeReply = root.lookupType('gamepb.homesteadpb.SpeedUpBuildingUpgradeReply');
    types.UnlockRegionRequest = root.lookupType('gamepb.homesteadpb.UnlockRegionRequest');
    types.UnlockRegionReply = root.lookupType('gamepb.homesteadpb.UnlockRegionReply');
    types.CompleteRegionUnlockRequest = root.lookupType('gamepb.homesteadpb.CompleteRegionUnlockRequest');
    types.CompleteRegionUnlockReply = root.lookupType('gamepb.homesteadpb.CompleteRegionUnlockReply');
    types.SpeedUpRegionUnlockRequest = root.lookupType('gamepb.homesteadpb.SpeedUpRegionUnlockRequest');
    types.ActivateFacilityRequest = root.lookupType('gamepb.homesteadpb.ActivateFacilityRequest');
    types.ActivateFacilityReply = root.lookupType('gamepb.homesteadpb.ActivateFacilityReply');
    types.Facility = root.lookupType('gamepb.homesteadpb.Facility');
    types.SpeedUpRegionUnlockReply = root.lookupType('gamepb.homesteadpb.SpeedUpRegionUnlockReply');
    types.AllCellsRequest = root.lookupType('gamepb.homesteadpb.AllCellsRequest');
    types.AllCellsReply = root.lookupType('gamepb.homesteadpb.AllCellsReply');
    types.PlaceFacilityRequest = root.lookupType('gamepb.homesteadpb.PlaceFacilityRequest');
    types.PlaceFacilityReply = root.lookupType('gamepb.homesteadpb.PlaceFacilityReply');
    types.MoveFacilityRequest = root.lookupType('gamepb.homesteadpb.MoveFacilityRequest');
    types.MoveFacilityReply = root.lookupType('gamepb.homesteadpb.MoveFacilityReply');
    types.RemoveFacilityRequest = root.lookupType('gamepb.homesteadpb.RemoveFacilityRequest');
    types.RemoveFacilityReply = root.lookupType('gamepb.homesteadpb.RemoveFacilityReply');

    // 用户
    types.LoginRequest = root.lookupType('gamepb.userpb.LoginRequest');
    types.LoginReply = root.lookupType('gamepb.userpb.LoginReply');
    types.HeartbeatRequest = root.lookupType('gamepb.userpb.HeartbeatRequest');
    types.HeartbeatReply = root.lookupType('gamepb.userpb.HeartbeatReply');
    types.ReportArkClickRequest = root.lookupType('gamepb.userpb.ReportArkClickRequest');
    types.ReportArkClickReply = root.lookupType('gamepb.userpb.ReportArkClickReply');

    // 农场
    types.AllLandsRequest = root.lookupType('gamepb.plantpb.AllLandsRequest');
    types.AllLandsReply = root.lookupType('gamepb.plantpb.AllLandsReply');
    types.HarvestRequest = root.lookupType('gamepb.plantpb.HarvestRequest');
    types.HarvestReply = root.lookupType('gamepb.plantpb.HarvestReply');
    types.WaterLandRequest = root.lookupType('gamepb.plantpb.WaterLandRequest');
    types.WaterLandReply = root.lookupType('gamepb.plantpb.WaterLandReply');
    types.WeedOutRequest = root.lookupType('gamepb.plantpb.WeedOutRequest');
    types.WeedOutReply = root.lookupType('gamepb.plantpb.WeedOutReply');
    types.InsecticideRequest = root.lookupType('gamepb.plantpb.InsecticideRequest');
    types.InsecticideReply = root.lookupType('gamepb.plantpb.InsecticideReply');
    types.RemovePlantRequest = root.lookupType('gamepb.plantpb.RemovePlantRequest');
    types.RemovePlantReply = root.lookupType('gamepb.plantpb.RemovePlantReply');
    types.PutInsectsRequest = root.lookupType('gamepb.plantpb.PutInsectsRequest');
    types.PutInsectsReply = root.lookupType('gamepb.plantpb.PutInsectsReply');
    types.PutWeedsRequest = root.lookupType('gamepb.plantpb.PutWeedsRequest');
    types.PutWeedsReply = root.lookupType('gamepb.plantpb.PutWeedsReply');
    types.UpgradeLandRequest = root.lookupType('gamepb.plantpb.UpgradeLandRequest');
    types.UpgradeLandReply = root.lookupType('gamepb.plantpb.UpgradeLandReply');
    types.UnlockLandRequest = root.lookupType('gamepb.plantpb.UnlockLandRequest');
    types.UnlockLandReply = root.lookupType('gamepb.plantpb.UnlockLandReply');
    types.CheckCanOperateRequest = root.lookupType('gamepb.plantpb.CheckCanOperateRequest');
    types.CheckCanOperateReply = root.lookupType('gamepb.plantpb.CheckCanOperateReply');
    types.FertilizeRequest = root.lookupType('gamepb.plantpb.FertilizeRequest');
    types.FertilizeReply = root.lookupType('gamepb.plantpb.FertilizeReply');

    // 背包/仓库
    types.BagRequest = root.lookupType('gamepb.itempb.BagRequest');
    types.GetBagTabRequest = root.lookupType('gamepb.itempb.GetBagTabRequest');
    types.GetBagTabReply = root.lookupType('gamepb.itempb.GetBagTabReply');
    types.GetBagRequest = root.lookupType('gamepb.itempb.GetBagRequest');
    types.GetBagReply = root.lookupType('gamepb.itempb.GetBagReply');
    types.BagReply = root.lookupType('gamepb.itempb.BagReply');
    types.SellRequest = root.lookupType('gamepb.itempb.SellRequest');
    types.SellReply = root.lookupType('gamepb.itempb.SellReply');
    types.UseRequest = root.lookupType('gamepb.itempb.UseRequest');
    types.UseReply = root.lookupType('gamepb.itempb.UseReply');
    types.BatchUseRequest = root.lookupType('gamepb.itempb.BatchUseRequest');
    types.BatchUseReply = root.lookupType('gamepb.itempb.BatchUseReply');
    types.PlantRequest = root.lookupType('gamepb.plantpb.PlantRequest');
    types.PlantReply = root.lookupType('gamepb.plantpb.PlantReply');

    // 商店
    types.ShopProfilesRequest = root.lookupType('gamepb.shoppb.ShopProfilesRequest');
    types.ShopProfilesReply = root.lookupType('gamepb.shoppb.ShopProfilesReply');
    types.ShopInfoRequest = root.lookupType('gamepb.shoppb.ShopInfoRequest');
    types.RotationBuyGoodsRequest = root.lookupType('gamepb.shoppb.RotationBuyGoodsRequest');
    types.RotationBuyGoodsReply = root.lookupType('gamepb.shoppb.RotationBuyGoodsReply');
    types.ShopInfoReply = root.lookupType('gamepb.shoppb.ShopInfoReply');
    types.GoodsInfo = root.lookupType('gamepb.shoppb.GoodsInfo');
    types.BuyGoodsRequest = root.lookupType('gamepb.shoppb.BuyGoodsRequest');
    types.BuyGoodsReply = root.lookupType('gamepb.shoppb.BuyGoodsReply');
    // 稀有(刷新)商店 shop_type=8: 2026-12-04 抓包 20261204-210625_新活动
    types.RefreshShopInfoRequest = root.lookupType('gamepb.shoppb.RefreshShopInfoRequest');
    types.RefreshShopInfoReply = root.lookupType('gamepb.shoppb.RefreshShopInfoReply');
    types.RefreshShopGoods = root.lookupType('gamepb.shoppb.RefreshShopGoods');
    types.RefreshShopRefreshOption = root.lookupType('gamepb.shoppb.RefreshShopRefreshOption');
    types.RefreshShopReset = root.lookupType('gamepb.shoppb.RefreshShopReset');
    types.RefreshShopBuyRequest = root.lookupType('gamepb.shoppb.RefreshShopBuyRequest');
    types.RefreshShopBuyReply = root.lookupType('gamepb.shoppb.RefreshShopBuyReply');
    types.GetMonthCardInfosRequest = root.lookupType('gamepb.mallpb.GetMonthCardInfosRequest');
    types.GetMonthCardInfosReply = root.lookupType('gamepb.mallpb.GetMonthCardInfosReply');
    types.ClaimMonthCardRewardRequest = root.lookupType('gamepb.mallpb.ClaimMonthCardRewardRequest');
    types.ClaimMonthCardRewardReply = root.lookupType('gamepb.mallpb.ClaimMonthCardRewardReply');
    types.GetTodayClaimStatusRequest = root.lookupType('gamepb.redpacketpb.GetTodayClaimStatusRequest');
    types.GetTodayClaimStatusReply = root.lookupType('gamepb.redpacketpb.GetTodayClaimStatusReply');
    types.ClaimRedPacketRequest = root.lookupType('gamepb.redpacketpb.ClaimRedPacketRequest');
    types.ClaimRedPacketReply = root.lookupType('gamepb.redpacketpb.ClaimRedPacketReply');
    types.GetMallListBySlotTypeRequest = root.lookupType('gamepb.mallpb.GetMallListBySlotTypeRequest');
    types.GetMallListBySlotTypeResponse = root.lookupType('gamepb.mallpb.GetMallListBySlotTypeResponse');
    types.MallGoods = root.lookupType('gamepb.mallpb.MallGoods');
    // ===== 广告服务 (iaapb, 2026-09-29 抓包新增) =====
    types.GetAdUnitsRequest = root.lookupType('gamepb.iaapb.GetAdUnitsRequest');
    types.GetAdUnitsReply = root.lookupType('gamepb.iaapb.GetAdUnitsReply');
    types.AdUnit = root.lookupType('gamepb.iaapb.AdUnit');
    types.RequestAdRequest = root.lookupType('gamepb.iaapb.RequestAdRequest');
    types.RequestAdReply = root.lookupType('gamepb.iaapb.RequestAdReply');
    types.ReportAdRequest = root.lookupType('gamepb.iaapb.ReportAdRequest');
    types.ReportAdReply = root.lookupType('gamepb.iaapb.ReportAdReply');
    types.AdPurchasedNotify = root.lookupType('gamepb.iaapb.AdPurchasedNotify');
    types.PurchaseRequest = root.lookupType('gamepb.mallpb.PurchaseRequest');
    types.PurchaseResponse = root.lookupType('gamepb.mallpb.PurchaseResponse');
    types.GetDailyGiftStatusRequest = root.lookupType('gamepb.qqvippb.GetDailyGiftStatusRequest');
    types.GetDailyGiftStatusReply = root.lookupType('gamepb.qqvippb.GetDailyGiftStatusReply');
    types.ClaimDailyGiftRequest = root.lookupType('gamepb.qqvippb.ClaimDailyGiftRequest');
    types.ClaimDailyGiftReply = root.lookupType('gamepb.qqvippb.ClaimDailyGiftReply');
    types.CheckCanShareRequest = root.lookupType('gamepb.sharepb.CheckCanShareRequest');
    types.CheckCanShareReply = root.lookupType('gamepb.sharepb.CheckCanShareReply');
    types.ReportShareRequest = root.lookupType('gamepb.sharepb.ReportShareRequest');
    types.ReportShareReply = root.lookupType('gamepb.sharepb.ReportShareReply');
    types.ClaimShareRewardRequest = root.lookupType('gamepb.sharepb.ClaimShareRewardRequest');
    types.ClaimShareRewardReply = root.lookupType('gamepb.sharepb.ClaimShareRewardReply');
    types.GetIllustratedListV2Request = root.lookupType('gamepb.illustratedpb.GetIllustratedListV2Request');
    types.GetIllustratedListV2Reply = root.lookupType('gamepb.illustratedpb.GetIllustratedListV2Reply');
    // 巨大图鉴总奖励(牧场重量分档位): 2026-11-22 抓包定案
    types.GetRanchWeightScoreV2Request = root.lookupType('gamepb.illustratedpb.GetRanchWeightScoreV2Request');
    types.GetRanchWeightScoreV2Reply = root.lookupType('gamepb.illustratedpb.GetRanchWeightScoreV2Reply');
    types.ClaimRanchWeightScoreRewardV2Request = root.lookupType('gamepb.illustratedpb.ClaimRanchWeightScoreRewardV2Request');
    types.ClaimRanchWeightScoreRewardV2Reply = root.lookupType('gamepb.illustratedpb.ClaimRanchWeightScoreRewardV2Reply');

    // 典藏室(珍藏室): 2026-11-07 抓包 20261107-155647_典藏室
    types.GetCollectionsRequest = root.lookupType('gamepb.collectionpb.GetCollectionsRequest');
    types.GetCollectionsReply = root.lookupType('gamepb.collectionpb.GetCollectionsReply');
    types.CollectionEntry = root.lookupType('gamepb.collectionpb.CollectionEntry');
    types.SceneDisplay = root.lookupType('gamepb.collectionpb.SceneDisplay');
    types.UpgradeCollectionRequest = root.lookupType('gamepb.collectionpb.UpgradeCollectionRequest');
    types.UpgradeCollectionReply = root.lookupType('gamepb.collectionpb.UpgradeCollectionReply');
    types.SwitchSceneDisplayRequest = root.lookupType('gamepb.collectionpb.SwitchSceneDisplayRequest');
    types.SwitchSceneDisplayReply = root.lookupType('gamepb.collectionpb.SwitchSceneDisplayReply');
    types.DisplayChangeNotify = root.lookupType('gamepb.collectionpb.DisplayChangeNotify');
    types.ClaimCollectionRewardRequest = root.lookupType('gamepb.collectionpb.ClaimCollectionRewardRequest');
    types.ClaimCollectionRewardReply = root.lookupType('gamepb.collectionpb.ClaimCollectionRewardReply');
    types.ClaimAllRewardsV2Request = root.lookupType('gamepb.illustratedpb.ClaimAllRewardsV2Request');
    types.ClaimAllRewardsV2Reply = root.lookupType('gamepb.illustratedpb.ClaimAllRewardsV2Reply');

    // 好友
    types.GetAllFriendsRequest = root.lookupType('gamepb.friendpb.GetAllRequest');
    types.GetAllFriendsReply = root.lookupType('gamepb.friendpb.GetAllReply');
    types.GetApplicationsRequest = root.lookupType('gamepb.friendpb.GetApplicationsRequest');
    types.GetApplicationsReply = root.lookupType('gamepb.friendpb.GetApplicationsReply');
    types.AcceptFriendsRequest = root.lookupType('gamepb.friendpb.AcceptFriendsRequest');
    types.AcceptFriendsReply = root.lookupType('gamepb.friendpb.AcceptFriendsReply');
    types.SyncAllFriendsRequest = root.lookupType('gamepb.friendpb.SyncAllRequest');
    types.SyncAllFriendsReply = root.lookupType('gamepb.friendpb.SyncAllReply');
    types.GetGameFriendsRequest = root.lookupType('gamepb.friendpb.GetGameFriendsRequest');

    // 访问
    types.VisitEnterRequest = root.lookupType('gamepb.visitpb.EnterRequest');
    types.VisitEnterReply = root.lookupType('gamepb.visitpb.EnterReply');
    types.VisitLeaveRequest = root.lookupType('gamepb.visitpb.LeaveRequest');
    types.VisitLeaveReply = root.lookupType('gamepb.visitpb.LeaveReply');

    // 狗
    types.DogInfo = root.lookupType('gamepb.dogpb.DogInfo');
    types.DogTypeInfo = root.lookupType('gamepb.dogpb.DogTypeInfo');
    types.DogFoodInfo = root.lookupType('gamepb.dogpb.DogFoodInfo');
    types.GetPetListRequest = root.lookupType('gamepb.dogpb.GetPetListRequest');
    types.GetPetListReply = root.lookupType('gamepb.dogpb.GetPetListReply');
    types.ActivateDogRequest = root.lookupType('gamepb.dogpb.ActivateDogRequest');
    types.ActivateDogReply = root.lookupType('gamepb.dogpb.ActivateDogReply');
    types.DeployDogRequest = root.lookupType('gamepb.dogpb.DeployDogRequest');
    types.DeployDogReply = root.lookupType('gamepb.dogpb.DeployDogReply');
    types.WithdrawDogRequest = root.lookupType('gamepb.dogpb.WithdrawDogRequest');
    types.WithdrawDogReply = root.lookupType('gamepb.dogpb.WithdrawDogReply');
    types.GetDogFoodListRequest = root.lookupType('gamepb.dogpb.GetDogFoodListRequest');
    types.GetDogFoodListReply = root.lookupType('gamepb.dogpb.GetDogFoodListReply');
    types.GetGuardLogsRequest = root.lookupType('gamepb.dogpb.GetGuardLogsRequest');
    types.GetGuardLogsReply = root.lookupType('gamepb.dogpb.GetGuardLogsReply');
    types.GetGuardRewardRequest = root.lookupType('gamepb.dogpb.GetGuardRewardRequest');
    types.GetGuardRewardReply = root.lookupType('gamepb.dogpb.GetGuardRewardReply');
    types.ClaimGuardRewardRequest = root.lookupType('gamepb.dogpb.ClaimGuardRewardRequest');
    types.ClaimGuardRewardReply = root.lookupType('gamepb.dogpb.ClaimGuardRewardReply');
    types.CapitalModeConfig = root.lookupType('gamepb.dogpb.CapitalModeConfig');
    types.GetCapitalModeRequest = root.lookupType('gamepb.dogpb.GetCapitalModeRequest');
    types.GetCapitalModeReply = root.lookupType('gamepb.dogpb.GetCapitalModeReply');
    types.SetCapitalModeRequest = root.lookupType('gamepb.dogpb.SetCapitalModeRequest');
    types.SetCapitalModeReply = root.lookupType('gamepb.dogpb.SetCapitalModeReply');
    types.FeedDogRequest = root.lookupType('gamepb.dogpb.FeedDogRequest');
    types.FeedDogReply = root.lookupType('gamepb.dogpb.FeedDogReply');

    // 任务
    types.TaskInfoRequest = root.lookupType('gamepb.taskpb.TaskInfoRequest');
    types.TaskInfoReply = root.lookupType('gamepb.taskpb.TaskInfoReply');
    types.ClaimTaskRewardRequest = root.lookupType('gamepb.taskpb.ClaimTaskRewardRequest');
    types.ClaimTaskRewardReply = root.lookupType('gamepb.taskpb.ClaimTaskRewardReply');
    types.BatchClaimTaskRewardRequest = root.lookupType('gamepb.taskpb.BatchClaimTaskRewardRequest');
    types.BatchClaimTaskRewardReply = root.lookupType('gamepb.taskpb.BatchClaimTaskRewardReply');
    types.ClaimDailyRewardRequest = root.lookupType('gamepb.taskpb.ClaimDailyRewardRequest');
    types.ClaimDailyRewardReply = root.lookupType('gamepb.taskpb.ClaimDailyRewardReply');
    types.ClientReportProgressRequest = root.lookupType('gamepb.taskpb.ClientReportProgressRequest');
    types.ClientReportProgressReply = root.lookupType('gamepb.taskpb.ClientReportProgressReply');

    // 邮箱
    types.GetEmailListRequest = root.lookupType('gamepb.emailpb.GetEmailListRequest');
    types.GetEmailListReply = root.lookupType('gamepb.emailpb.GetEmailListReply');
    types.ClaimEmailRequest = root.lookupType('gamepb.emailpb.ClaimEmailRequest');
    types.ClaimEmailReply = root.lookupType('gamepb.emailpb.ClaimEmailReply');
    types.BatchClaimEmailRequest = root.lookupType('gamepb.emailpb.BatchClaimEmailRequest');
    types.BatchClaimEmailReply = root.lookupType('gamepb.emailpb.BatchClaimEmailReply');

    // 服务器推送通知
    types.LandsNotify = root.lookupType('gamepb.plantpb.LandsNotify');
    types.BasicNotify = root.lookupType('gamepb.userpb.BasicNotify');
    types.KickoutNotify = root.lookupType('gatepb.KickoutNotify');
    types.FriendApplicationReceivedNotify = root.lookupType('gamepb.friendpb.FriendApplicationReceivedNotify');
    types.FriendAddedNotify = root.lookupType('gamepb.friendpb.FriendAddedNotify');
    types.InteractRecordsRequest = root.lookupType('gamepb.interactpb.InteractRecordsRequest');
    types.InteractRecordsReply = root.lookupType('gamepb.interactpb.InteractRecordsReply');
    types.ItemNotify = root.lookupType('gamepb.itempb.ItemNotify');
    types.GoodsUnlockNotify = root.lookupType('gamepb.shoppb.GoodsUnlockNotify');
    types.TaskInfoNotify = root.lookupType('gamepb.taskpb.TaskInfoNotify');


    // 活动
    types.ActivityListRequest = root.lookupType('gamepb.activitypb.ListRequest');
    types.GetGroupRequest = root.lookupType('gamepb.activitypb.GetGroupRequest');
    types.GetGroupReply = root.lookupType('gamepb.activitypb.GetGroupReply');
    types.ActivityListReply = root.lookupType('gamepb.activitypb.ListReply');
    types.ActivityOperateRequest = root.lookupType('gamepb.activitypb.OperateRequest');
    types.ActivityOperateReply = root.lookupType('gamepb.activitypb.OperateReply');
    // 夺宝(抢宝) —— 实测 2026-09-17 抓包
    types.TreasureHuntQueryReq = root.lookupType('gamepb.activitypb.TreasureHuntQueryReq');
    types.TreasureHuntQueryRsp = root.lookupType('gamepb.activitypb.TreasureHuntQueryRsp');
    types.TreasureHuntList = root.lookupType('gamepb.activitypb.TreasureHuntList');
    types.TreasureInfo = root.lookupType('gamepb.activitypb.TreasureInfo');
    types.TreasureBookSlot = root.lookupType('gamepb.activitypb.TreasureBookSlot');
    types.TreasureHuntChallengeReq = root.lookupType('gamepb.activitypb.TreasureHuntChallengeReq');
    types.TreasureHuntChallengeRsp = root.lookupType('gamepb.activitypb.TreasureHuntChallengeRsp');
    types.TreasureHuntBattle = root.lookupType('gamepb.activitypb.TreasureHuntBattle');
    types.TreasureHuntMiscReq = root.lookupType('gamepb.activitypb.TreasureHuntMiscReq');
    types.TreasureHuntMiscRsp = root.lookupType('gamepb.activitypb.TreasureHuntMiscRsp');
    types.TreasureHuntSettleRsp = root.lookupType('gamepb.activitypb.TreasureHuntSettleRsp');
    types.ActivityBodyTreasureHunt = root.lookupType('gamepb.activitypb.ActivityBodyTreasureHunt');

    // 赛季/战令
    types.GetSeasonInfoRequest = root.lookupType('gamepb.seasonpb.GetSeasonInfoRequest');
    types.GetSeasonInfoReply = root.lookupType('gamepb.seasonpb.GetSeasonInfoReply');
    types.ClaimBattlePassRewardsRequest = root.lookupType('gamepb.seasonpb.ClaimBattlePassRewardsRequest');
    types.ClaimBattlePassRewardsReply = root.lookupType('gamepb.seasonpb.ClaimBattlePassRewardsReply');

    // 图鉴 (补充: 列表条目与奖励类型)
    types.IllustratedItem = root.lookupType('gamepb.illustratedpb.IllustratedItem');
    types.IllustratedReward = root.lookupType('gamepb.illustratedpb.IllustratedReward');

    // 神秘商店
    types.GetActiveNPCRequest = root.lookupType('gamepb.mysteryshoppb.GetActiveNPCRequest');
    types.GetActiveNPCReply = root.lookupType('gamepb.mysteryshoppb.GetActiveNPCReply');
    types.MysteryGoods = root.lookupType('gamepb.mysteryshoppb.MysteryGoods');
    types.MysteryBuyRequest = root.lookupType('gamepb.mysteryshoppb.BuyRequest');
    types.MysteryBuyReply = root.lookupType('gamepb.mysteryshoppb.BuyReply');

    // 节令小礼
    types.GetSolarTermsRequest = root.lookupType('gamepb.solartermspb.GetSolarTermsRequest');
    types.GetSolarTermsReply = root.lookupType('gamepb.solartermspb.GetSolarTermsReply');
    types.ClaimSolarTermsRequest = root.lookupType('gamepb.solartermspb.ClaimSolarTermsRequest');
    types.ClaimSolarTermsReply = root.lookupType('gamepb.solartermspb.ClaimSolarTermsReply');

    // 雨落成诗 (天气活动)
    types.GetWeatherStatusRequest = root.lookupType('gamepb.weatherpb.GetWeatherStatusRequest');
    types.GetWeatherStatusReply = root.lookupType('gamepb.weatherpb.GetWeatherStatusReply');
    types.WeatherGroupReply = root.lookupType('gamepb.weatherpb.WeatherGroupReply');
    types.WeatherUseBottleOnFriendReq = root.lookupType('gamepb.weatherpb.WeatherUseBottleOnFriendReq');
    types.WeatherUpgradeResearchReq = root.lookupType('gamepb.weatherpb.WeatherUpgradeResearchReq');
    types.WeatherUseItemOnSelfRequest = root.lookupType('gamepb.weatherpb.UseItemOnSelfRequest');

    // 公益小红花
    types.CharityGroupReply = root.lookupType('gamepb.charitypb.CharityGroupReply');
    types.CharityOperateReply = root.lookupType('gamepb.charitypb.CharityOperateReply');
    types.CharityActivityData = root.lookupType('gamepb.charitypb.CharityActivityData');
    types.CharityBody = root.lookupType('gamepb.charitypb.CharityBody');

    // 分享
    types.CheckCanShareRequest = root.lookupType('gamepb.sharepb.CheckCanShareRequest');
    types.CheckCanShareReply = root.lookupType('gamepb.sharepb.CheckCanShareReply');
    types.ReportShareRequest = root.lookupType('gamepb.sharepb.ReportShareRequest');
    types.ReportShareReply = root.lookupType('gamepb.sharepb.ReportShareReply');

        // Proto 加载完成
    log('系统', 'Protobuf 定义加载完成');
}

function getRoot() {
    return root;
}

module.exports = { loadProto, types, getRoot };
